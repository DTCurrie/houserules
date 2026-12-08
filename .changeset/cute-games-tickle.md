---
'@houserules/cli': patch
---

Bash guard refuses an unquoted --flag=GLOB in a `zsh -c` nested under another shell's `-c`.
