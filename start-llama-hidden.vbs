' Starts llama-server in the background without a console window.
' Edit the paths below if your llama.cpp or model files are in a different place.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
llamaDir = "C:\LocalAI\llama.cpp"
modelDir = "C:\LocalAI\models"
slotDir = llamaDir & "\slot-cache"
model = modelDir & "\gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf"
mmproj = modelDir & "\mmproj-gemma-4-26B-A4B-it-Q8_0.gguf"
cpuFlags = "-t 6 -tb 12 -b 1024 -ub 512"
' Production core pinning: six physical cores for generation, all threads for batch.
' Edit or remove cpuMasks on a CPU without 12 logical cores.
cpuMasks = "-C 0x555 -Cb 0xFFF --cpu-strict 1 --cpu-strict-batch 1"
sh.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
If fso.FileExists("llama-cpu.json") Then
  Set procEnv = sh.Environment("PROCESS")
  procEnv("MODEL") = model
  Set lookup = sh.Exec("node scripts\optimize.mjs --flags")
  If Not lookup.StdOut.AtEndOfStream Then cpuFlags = lookup.StdOut.ReadLine
End If
sh.CurrentDirectory = llamaDir
If Not fso.FolderExists(slotDir) Then fso.CreateFolder(slotDir)
cmd = "llama-server.exe -m """ & model & """ --mmproj """ & mmproj & """ --alias gemma4-26b " & cpuFlags & " " & cpuMasks & " -c 16384 -np 1 -fa on -ctk q8_0 -ctv q8_0 --jinja --host 127.0.0.1 --port 8080 --slot-save-path """ & slotDir & """"
sh.Run cmd, 0, False
