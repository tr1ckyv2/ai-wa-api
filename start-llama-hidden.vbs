' Starts llama-server in the background without a console window.
' Edit the paths below if your llama.cpp or model files are in a different place.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
llamaDir = "C:\LocalAI\llama.cpp"
modelDir = "C:\LocalAI\models"
slotDir = llamaDir & "\slot-cache"
model = modelDir & "\gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf"
mmproj = modelDir & "\mmproj-gemma-4-26B-A4B-it-Q8_0.gguf"
sh.CurrentDirectory = llamaDir
If Not fso.FolderExists(slotDir) Then fso.CreateFolder(slotDir)
cmd = "llama-server.exe -m """ & model & """ --mmproj """ & mmproj & """ --alias gemma4-26b -t 6 -c 16384 -b 1024 -ub 512 -np 1 -fa on -ctk q8_0 -ctv q8_0 --jinja --host 127.0.0.1 --port 8080 --slot-save-path """ & slotDir & """"
sh.Run cmd, 0, False
