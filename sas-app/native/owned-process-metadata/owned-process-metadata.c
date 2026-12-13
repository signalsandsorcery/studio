/* SPDX-License-Identifier: MIT
 * Authored scoped metadata inspector. No signalling or all-process enumeration.
 * Absence is never asserted here: ESRCH alone is not an independent exit witness.
 */
#include <libproc.h>
#include <sys/proc_info.h>
#include <sys/types.h>
#include <unistd.h>
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define RECORD_LIMIT 1024
#define OUTPUT_LIMIT 65536
#define PATH_LIMIT 4096
#define SAFE_INTEGER UINT64_C(9007199254740991)
struct record { struct proc_bsdinfo info; char executable[PATH_LIMIT]; };
static struct record records[RECORD_LIMIT];
static char output[OUTPUT_LIMIT];
static size_t used;
static struct timespec began;
static pid_t own_group;
static uid_t own_uid;

static void fail(const char *code) {
    /* Fixed codes only. No paths, arguments or partial stdout on failure. */
    (void)fprintf(stderr, "%s\n", code);
    exit(2);
}
static void deadline(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) fail("CLOCK_FAILED");
    const int64_t ns = ((int64_t)now.tv_sec - (int64_t)began.tv_sec) * INT64_C(1000000000)
        + (int64_t)now.tv_nsec - (int64_t)began.tv_nsec;
    if (ns < 0 || ns > INT64_C(900000000)) fail("DEADLINE");
}
static void info(pid_t pid, struct proc_bsdinfo *result) {
    deadline();
    memset(result, 0, sizeof(*result));
    errno = 0;
    const int n = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, result, (int)sizeof(*result));
    if (n != (int)sizeof(*result)) {
        if (errno == EPERM || errno == EACCES) fail("INSPECTION_DENIED");
        if (errno == ESRCH) fail("PID_UNAVAILABLE_UNWITNESSED");
        fail("SHORT_METADATA");
    }
    if (result->pbi_pid != (uint32_t)pid || result->pbi_pgid != (uint32_t)own_group ||
        result->pbi_uid != own_uid || result->pbi_ruid != own_uid) fail("OUT_OF_SCOPE");
    if (result->pbi_start_tvsec > SAFE_INTEGER || result->pbi_start_tvusec >= UINT64_C(1000000)) fail("INVALID_BIRTH");
}
static int same(const struct proc_bsdinfo *a, const struct proc_bsdinfo *b) {
    return a->pbi_pid == b->pbi_pid && a->pbi_ppid == b->pbi_ppid && a->pbi_pgid == b->pbi_pgid &&
        a->pbi_uid == b->pbi_uid && a->pbi_ruid == b->pbi_ruid &&
        a->pbi_start_tvsec == b->pbi_start_tvsec && a->pbi_start_tvusec == b->pbi_start_tvusec;
}
static void executable_path(pid_t pid, char *buffer, size_t size) {
    memset(buffer, 0, size);
    deadline();
    const int n = proc_pidpath(pid, buffer, (uint32_t)size);
    if (n <= 0 || (size_t)n >= size || buffer[0] != '/' || strnlen(buffer, size) != (size_t)n) fail("PATH_INSPECTION_FAILED");
}
static int same_record(const struct record *a, const struct record *b) {
    return same(&a->info, &b->info) && strcmp(a->executable, b->executable) == 0;
}
static void sample(pid_t pid, struct record *r) {
    struct proc_bsdinfo middle, after;
    char repeated[PATH_LIMIT];
    info(pid, &r->info);
    executable_path(pid, r->executable, sizeof(r->executable));
    info(pid, &middle);
    executable_path(pid, repeated, sizeof(repeated));
    info(pid, &after);
    if (!same(&r->info, &middle) || !same(&r->info, &after) || strcmp(r->executable, repeated)) fail("UNSTABLE_IDENTITY");
    /* Bounded repeated observations are not an atomic kernel exec/identity guarantee. */
}
static void append(const char *format, ...) {
    va_list args;
    va_start(args, format);
    const int n = vsnprintf(output + used, sizeof(output) - used, format, args);
    va_end(args);
    if (n < 0 || (size_t)n >= sizeof(output) - used) fail("OUTPUT_LIMIT");
    used += (size_t)n;
}
static void json_path(const char *s) {
    /* Reject non-ASCII instead of lossy byte-to-Unicode conversion. Candidate mounts are ASCII. */
    append("\"");
    for (const unsigned char *p = (const unsigned char *)s; *p; ++p) {
        if (*p >= 128) fail("PATH_ENCODING_UNSUPPORTED");
        if (*p == '"' || *p == '\\') append("\\%c", *p);
        else if (*p < 32) append("\\u%04x", (unsigned int)*p);
        else append("%c", *p);
    }
    append("\"");
}
static void emit_record(const struct record *r) {
    const struct proc_bsdinfo *b = &r->info;
    append("{\"pid\":%u,\"ppid\":%u,\"pgid\":%u,\"uid\":%u,\"realUid\":%u,\"startSec\":%" PRIu64 ",\"startUsec\":%" PRIu64 ",\"executable\":",
        b->pbi_pid, b->pbi_ppid, b->pbi_pgid, b->pbi_uid, b->pbi_ruid,
        (uint64_t)b->pbi_start_tvsec, (uint64_t)b->pbi_start_tvusec);
    json_path(r->executable); append("}");
}
static size_t group_pids(pid_t *pids) {
    deadline();
    int capacity = 256;
    int bytes = proc_listpids(PROC_PGRP_ONLY, (uint32_t)own_group, pids, capacity * (int)sizeof(pid_t));
    if (bytes == capacity * (int)sizeof(pid_t)) {
        capacity = RECORD_LIMIT;
        deadline();
        bytes = proc_listpids(PROC_PGRP_ONLY, (uint32_t)own_group, pids, capacity * (int)sizeof(pid_t));
    }
    if (bytes <= 0 || bytes >= capacity * (int)sizeof(pid_t) || bytes % (int)sizeof(pid_t)) fail("GROUP_INSPECTION_FAILED");
    return (size_t)bytes / sizeof(pid_t);
}
static void lineage(pid_t requested, pid_t caller) {
    pid_t cursor = requested;
    for (int depth = 0; depth < 64; ++depth) {
        struct proc_bsdinfo b;
        info(cursor, &b);
        if (cursor == caller) return;
        if (b.pbi_ppid <= 1 || b.pbi_ppid == (uint32_t)cursor || b.pbi_ppid > INT_MAX) fail("OUT_OF_SCOPE");
        cursor = (pid_t)b.pbi_ppid;
    }
    fail("LINEAGE_LIMIT");
}
int main(int argc, char **argv) {
    if (clock_gettime(CLOCK_MONOTONIC, &began) != 0) fail("CLOCK_FAILED");
    own_group = getpgrp(); own_uid = getuid();
    if (own_group <= 1 || geteuid() != own_uid || getegid() != getgid()) fail("INVALID_OBSERVER");
    const pid_t self = getpid(), caller = getppid();
    struct record observer, parent, parent_after;
    sample(self, &observer); sample(caller, &parent);
    const int group = argc == 2 && strcmp(argv[1], "--owned-group") == 0;
    pid_t requested = 0;
    if (!group) {
        if (argc != 3 || strcmp(argv[1], "--pid") != 0 || !argv[2][0]) fail("INVALID_ARGUMENT");
        for (const char *p = argv[2]; *p; ++p) if (*p < '0' || *p > '9') fail("INVALID_ARGUMENT");
        errno = 0; char *end = NULL; const long pid = strtol(argv[2], &end, 10);
        if (errno || !end || *end || pid <= 1 || pid > INT_MAX || argv[2][0] == '0') fail("INVALID_ARGUMENT");
        requested = (pid_t)pid;
        lineage(requested, caller); sample(requested, &records[0]); lineage(requested, caller);
    }
    size_t count = 1;
    pid_t pids[RECORD_LIMIT], after[RECORD_LIMIT];
    if (group) {
        count = group_pids(pids);
        int saw_self = 0, saw_parent = 0;
        for (size_t i = 0; i < count; ++i) {
            if (pids[i] <= 1) fail("INVALID_GROUP_PID");
            for (size_t j = 0; j < i; ++j) if (pids[i] == pids[j]) fail("DUPLICATE_PID");
            sample(pids[i], &records[i]);
            if (pids[i] == self) { if (!same_record(&records[i], &observer)) fail("UNSTABLE_OBSERVER"); saw_self = 1; }
            if (pids[i] == caller) saw_parent = 1;
        }
        if (!saw_self || !saw_parent) fail("INCOMPLETE_GROUP");
        const size_t again = group_pids(after);
        if (again != count) fail("UNSTABLE_GROUP");
        for (size_t i = 0; i < again; ++i) {
            size_t j = 0; for (; j < count; ++j) if (after[i] == pids[j]) break;
            if (j == count) fail("UNSTABLE_GROUP");
            for (size_t k = 0; k < i; ++k) if (after[k] == after[i]) fail("DUPLICATE_PID");
            struct record closing; sample(after[i], &closing);
            if (!same_record(&closing, &records[j])) fail("UNSTABLE_IDENTITY");
        }
    }
    if (!group) {
        struct record closing;
        sample(requested, &closing);
        lineage(requested, caller);
        if (!same_record(&closing, &records[0])) fail("UNSTABLE_IDENTITY");
    }
    sample(caller, &parent_after);
    if (getppid() != caller || !same_record(&parent, &parent_after)) fail("UNSTABLE_CALLER");
    append("{\"schema\":1,\"operation\":\"%s\",\"observer\":", group ? "owned-group" : "pid");
    emit_record(&observer);
    append(",\"status\":\"ok\",\"records\":[");
    for (size_t i = 0; i < count; ++i) { if (i) append(","); emit_record(&records[i]); }
    append("]}\n"); deadline();
    if (fwrite(output, 1, used, stdout) != used || fflush(stdout) != 0) return 3;
    return 0;
}
