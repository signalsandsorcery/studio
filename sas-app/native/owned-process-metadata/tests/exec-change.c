/* SPDX-License-Identifier: MIT
 * UNCOMPILED mock SDK harness; no real process inspection. Separate native grant required.
 * Run pid-mid-exec, pid-end-exec, group-mid-exec, group-end-exec: expect exit2,
 * stderr UNSTABLE_IDENTITY, empty stdout. Stable pid/group controls expect exit0.
 */
#define proc_pidinfo mock_proc_pidinfo
#define proc_pidpath mock_proc_pidpath
#define proc_listpids mock_proc_listpids
#define getpid mock_getpid
#define getppid mock_getppid
#define getpgrp mock_getpgrp
#define getuid mock_getuid
#define geteuid mock_geteuid
#define getgid mock_getgid
#define getegid mock_getegid
#define main helper_program_main
#include "../owned-process-metadata.c"
#undef main
static int path_calls[104];
static int change_after;
pid_t mock_getpid(void) { return 102; }
pid_t mock_getppid(void) { return 101; }
pid_t mock_getpgrp(void) { return 100; }
uid_t mock_getuid(void) { return 501; }
uid_t mock_geteuid(void) { return 501; }
gid_t mock_getgid(void) { return 20; }
gid_t mock_getegid(void) { return 20; }
int mock_proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int size) {
    (void)arg;
    if (flavor != PROC_PIDTBSDINFO || size != (int)sizeof(struct proc_bsdinfo) || pid < 101 || pid > 103) return 0;
    struct proc_bsdinfo *b = buffer;
    memset(b, 0, sizeof(*b));
    b->pbi_pid = (uint32_t)pid; b->pbi_ppid = pid == 101 ? 100 : 101; b->pbi_pgid = 100;
    b->pbi_uid = 501; b->pbi_ruid = 501; b->pbi_start_tvsec = (uint64_t)pid; b->pbi_start_tvusec = 1;
    return size;
}
int mock_proc_pidpath(int pid, void *buffer, uint32_t size) {
    if (pid < 101 || pid > 103) return 0;
    const char *p = pid == 101 ? "/controlled/app" : pid == 102 ? "/controlled/helper" : "/controlled/core";
    if (pid == 103 && ++path_calls[pid] > change_after && change_after > 0) p = "/controlled/changed-executable";
    const int n = snprintf(buffer, size, "%s", p);
    return n;
}
int mock_proc_listpids(uint32_t type, uint32_t typeinfo, void *buffer, int size) {
    const pid_t group[] = {101, 102, 103};
    if (type != PROC_PGRP_ONLY || typeinfo != 100 || size < (int)sizeof(group)) return 0;
    memcpy(buffer, group, sizeof(group));
    return (int)sizeof(group);
}
int main(int argc, char **argv) {
    if (argc != 2) return 4;
    const int group = strncmp(argv[1], "group-", 6) == 0;
    if (strcmp(argv[1], "pid-mid-exec") == 0 || strcmp(argv[1], "group-mid-exec") == 0) change_after = 1;
    else if (strcmp(argv[1], "pid-end-exec") == 0 || strcmp(argv[1], "group-end-exec") == 0) change_after = 2;
    else if (strcmp(argv[1], "pid-stable") != 0 && strcmp(argv[1], "group-stable") != 0) return 4;
    char name[] = "mock-helper", group_arg[] = "--owned-group", pid_arg[] = "--pid", child[] = "103";
    char *args[] = {name, group ? group_arg : pid_arg, child, NULL};
    return helper_program_main(group ? 2 : 3, args);
}
