---
'@houserules/cli': minor
'@houserules/api': minor
'@houserules/payload': patch
---

The Bash guard quotes an unquoted `--flag=GLOB` word under zsh instead of refusing it, with a `guard.zshGlob` setting.
