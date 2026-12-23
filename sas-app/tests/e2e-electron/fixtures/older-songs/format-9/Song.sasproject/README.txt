This folder is a Signals & Sorcery project (.sasproject).

manifest.json lists every file that is part of the project, with its sha256; nothing else is trusted.
project.json and clips/*.json are the document (canonical JSON). Each arrangement is a folder under
arrangement/ (doc.json, its document, and ops.jsonl, its history). plugin-state/, audio/, freezes/ and
intent-data/ hold content-addressed files named by their sha256. intents.jsonl and each ops.jsonl are
append-only logs (undo history). .cache/ is not part of the project and is safe to delete. .lock is held
while a core has the project open. Copy the whole folder to share it.
