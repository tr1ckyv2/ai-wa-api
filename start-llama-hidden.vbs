' Starts llama-server in the background without a console window.
' Edit the paths below if your llama.cpp or model files are in a different place.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
llamaDir = "C:\LocalAI\llama.cpp"
modelDir = "C:\LocalAI\models"
slotDir = llamaDir & "\slot-cache"
model = modelDir & "\gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf"
mmproj = modelDir & "\mmproj-gemma-4-26B-A4B-it-Q8_0.gguf"
' Default CPU profile: six physical cores for generation, all logical CPUs for batch.
' Change the masks in scripts\optimize.mjs (or CPU_MASK/BATCH_CPU_MASK) for another CPU.
cpuFlags = "-t 6 -tb 12 -b 1024 -ub 512 -C 0x555 -Cb 0xFFF --cpu-strict 1 --cpu-strict-batch 1"
projectDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = projectDir
If fso.FileExists("llama-cpu.json") Then
  Set procEnv = sh.Environment("PROCESS")
  procEnv("MODEL") = model
  flagsFile = projectDir & "\llama-cpu.flags.tmp"
  ' Run node hidden and read the flags from a file; Exec can open a console window.
  On Error Resume Next
  sh.Run "cmd /c node scripts\optimize.mjs --flags > """ & flagsFile & """ 2>nul", 0, True
  If Err.Number = 0 And fso.FileExists(flagsFile) Then
    Set f = fso.OpenTextFile(flagsFile, 1)
    If Not f.AtEndOfStream Then
      line = Trim(f.ReadLine)
      If Len(line) > 0 Then cpuFlags = line
    End If
    f.Close
    fso.DeleteFile flagsFile
  End If
  On Error GoTo 0
End If
sh.CurrentDirectory = llamaDir
If Not fso.FolderExists(slotDir) Then fso.CreateFolder(slotDir)
cmd = "llama-server.exe -m """ & model & """ --mmproj """ & mmproj & """ --alias gemma4-26b " & cpuFlags & " -c 16384 -np 1 -fa on -ctk q8_0 -ctv q8_0 --jinja --host 127.0.0.1 --port 8080 --slot-save-path """ & slotDir & """"
sh.Run cmd, 0, False
