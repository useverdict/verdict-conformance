import VerdictSpec

open Lean VerdictSpec

def main (args : List String) : IO UInt32 := do
  if args != ["--stdio"] then
    (← IO.getStderr).putStrLn "Usage: verdict-spec --stdio"
    return 1
  let stdin ← IO.getStdin
  let stdout ← IO.getStdout
  repeat
    let line ← stdin.getLine
    if line.isEmpty then break
    stdout.putStrLn (workerResponse line).compress
    stdout.flush
  return 0
