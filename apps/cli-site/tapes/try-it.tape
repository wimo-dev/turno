# A text recording for the docs site: turno demo and the first look around (Get started > Try it).
# Render it with: pnpm build && pnpm cli-site:tapes try-it   (see apps/cli-site/scripts/render-tapes.mjs)
# Everything runs in throwaway HOMEs, like docs/demo/demo.tape.
Output apps/cli-site/.tmp/try-it.txt

Set Shell "bash"
Set FontSize 12
Set Width 1100
Set Height 1300
Set Padding 10
Set TypingSpeed 5ms
Set WaitPattern /turno demo .*[%$]$/
Set WaitTimeout 30s

Hide
Type "exec docs/demo/setup.sh"
Enter
Sleep 1.5s
Type "clear"
Enter
Sleep 300ms
Show

Type "turno demo" Enter
Wait
Sleep 1s
Type "turno" Enter
Wait
Sleep 500ms
Type "turno mcp list" Enter
Wait
Sleep 500ms

Type "exit" Enter
Sleep 2.5s

Hide
Type `rm -rf "$TURNO_VHS"`
Enter
Sleep 300ms
