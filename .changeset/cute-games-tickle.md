---
'@houserules/cli': patch
---

Bash guard refuses an unquoted `--flag=GLOB` inside any `zsh -c` layer under any shell and states its real exit code.
