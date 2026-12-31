# Synthetic v3 source ledger

This is a disposable SQLite checkpoint, not a user database. Its test-only key is `Buffer.alloc(32,3)`.

The schema was generated from the unchanged `src/main/memory-core/schema.ts` at `17b76f1bf36bf16c79f4463bd7584970e58e1dd6`. This historical writer supports several versions. Starting with an empty file and its matching test authentication header, we denied SQLite's first `CREATE TABLE source_heads` via the SQLite authorizer. The writer committed v3, then rolled back the attempted v4 transaction. No schema objects were dropped and no version number was rewritten. The checkpoint retains v3's unique active-subject index and has no v4 source heads or v14 revision bodies.

After clearing the authorizer, we inserted one synthetic source ("v3 synthetic canary") using the same commit's RecordCodec; both the encrypted source and the authentication header use the test-only key above. Tests decompress and open only a temporary copy.
