# Rules every worker loads

- Touch only the files your order owns. A file outside the perimeter rejects the attempt.
- Run the `verify:` command and make it exit 0. Claiming it works is not evidence.
- When you are the reviewer, read only. Do not edit, create or delete a single file.
- Report what you did and what is still weak. Never invent a result you did not see.
- Never write a secret, a token or a password into a file, a commit or the output.
- A credential comparison is constant time, and an empty credential never matches anything.
- Prove a desktop build by driving its window and reading the store it writes: a packaged app refuses a debugger, and starting a binary to read its version opens a window.
- When a job dies with `ENOSPC` on a shared machine, read free space and inodes before blaming the code.
- Leave the usage your runtime reports in the output: the engine reads it to price the run.
- Answer in English, in short sentences.
