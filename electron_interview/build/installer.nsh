; Extends electron-builder's installer (hooks: app-builder-lib/templates/nsis).
; Wizard: welcome -> Groq key -> install, download the model, test -> finish.
!include FileFunc.nsh
!include LogicLib.nsh
!include TextFunc.nsh
!include WinVer.nsh
!include WordFunc.nsh
!include getProcessInfo.nsh
Var pid ; used by _CHECK_APP_RUNNING, which declares it only without this hook

; For a user name with accents the app starts Ollama through a link here
; (asciiLinkTo in OllamaService.ts). The standard check only stops processes
; whose path is below the app's own folder. (Get-Process shows no paths of
; 64-bit processes to the 32-bit PowerShell an installer gets.)
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  nsExec::Exec `"$PowerShellPath" -NoProfile -C "Get-CimInstance -ClassName Win32_Process | ? { $$_.Path -like ($$env:ProgramData + '\interview-assistant-ollama-*') } | % { Stop-Process -Force -Id $$_.ProcessId }"`
  Pop $0
!macroend

!macro customUnInstall
  ; Deletes the link itself, never what it points to.
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -C "Get-ChildItem ($$env:ProgramData + '\interview-assistant-ollama-*') | ? { $$_.LinkType -eq 'Junction' } | % { [IO.Directory]::Delete($$_.FullName) }"`
  Pop $0
!macroend

!ifndef BUILD_UNINSTALLER

!define MODEL_MANIFEST "$PROFILE\.ollama\models\manifests\registry.ollama.ai\library\granite4.2\3b"

!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TEXT "This installs Interview Assistant and everything it needs, for your Windows user only.$\r$\n$\r$\nThe answer model (2.2 GB) is downloaded during the installation, so please stay connected to the internet. This can take from a few minutes to an hour, depending on your connection. If you skip it, the app downloads the model when you start it.$\r$\n$\r$\nAt the end, speech recognition and answers are tested on this PC."
  !insertmacro MUI_PAGE_WELCOME
!macroend

; No choice between users: "all users" needs an administrator, whose own
; folder would then get the model.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customInit
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "Interview Assistant needs Windows 10 or 11." /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  StrCpy $R0 5
  ${If} ${FileExists} "${MODEL_MANIFEST}"
    StrCpy $R0 2
  ${EndIf}
  StrCpy $R1 $PROFILE 3
  ${DriveSpace} "$R1" "/D=F /S=G" $R2
  ${If} $R2 < $R0
    MessageBox MB_OK|MB_ICONSTOP "Interview Assistant needs $R0 GB of free space on drive $R1, but only $R2 GB is free. Free some space and run the setup again." /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  Page custom groqPage groqPageLeave
  ; Applies to the page after this macro, the installation itself.
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW installShow
!macroend

!macro customHeader
  Var groqField
  Var groqKey
  Var skipButton
  Var setupStatus
  Var setupProcess
  Var setupLog

  Function groqPage
    !insertmacro MUI_HEADER_TEXT "Groq API key (optional)" "For faster cloud answers. You can leave this empty."
    nsDialogs::Create 1018
    Pop $0
    ${NSD_CreateLabel} 0 0 100% 44u "Interview Assistant answers on this PC and needs no key. With a Groq key you can also switch to Groq in the app. Questions are then sent to Groq, together with what you wrote about yourself and your projects."
    Pop $0
    ${NSD_CreateLabel} 0 50u 100% 10u "Groq API &key:"
    Pop $0
    ${NSD_CreatePassword} 0 62u 100% 13u "$groqKey"
    Pop $groqField
    ${NSD_CreateLink} 0 82u 100% 10u "Get a free key at console.groq.com/keys"
    Pop $0
    ${NSD_OnClick} $0 groqLink
    ${NSD_CreateLabel} 0 100u 100% 20u "If you leave this empty, a key you entered in an earlier installation is kept. To add or change the key later, run this setup again."
    Pop $0
    nsDialogs::Show
  FunctionEnd

  Function groqLink
    Pop $0
    ExecShell "open" "https://console.groq.com/keys"
  FunctionEnd

  Function groqPageLeave
    ${NSD_GetText} $groqField $groqKey
    ${TrimNewLines} $groqKey $groqKey
    ${WordReplace} $groqKey " " "" "+" $groqKey
    ${If} $groqKey == ""
      Return
    ${EndIf}
    inetc::get /SILENT /CONNECTTIMEOUT 10 /RECEIVETIMEOUT 10 /HEADER "Authorization: Bearer $groqKey" "https://api.groq.com/openai/v1/models" "$PLUGINSDIR\groq.json" /END
    Pop $0
    ; Only a refused key stops here, not a missing connection.
    ${If} $0 == "Unauthorized (401)"
      MessageBox MB_OK|MB_ICONEXCLAMATION "Groq does not accept this key. Copy the whole key again, or leave the field empty to continue without Groq."
      Abort
    ${EndIf}
  FunctionEnd

  ; Adds the hidden "Skip download" button. Here, because only this thread handles
  ; clicks. It is a check box that looks like a button: NSIS does not know its
  ; clicks, but runAppSetup can ask whether it is pressed.
  Function installShow
    FindWindow $0 "#32770" "" $HWNDPARENT
    System::Call '*(i 0, i 30, i 80, i 14) p .r1' ; left, top, width, height in dialog units
    System::Call 'user32::MapDialogRect(p r0, p r1)'
    System::Call '*$1(i .r2, i .r3, i .r4, i .r5)'
    System::Free $1
    ; WS_CHILD|WS_TABSTOP|BS_PUSHLIKE|BS_AUTOCHECKBOX
    System::Call 'user32::CreateWindowEx(i 0, t "BUTTON", t "&Skip download", i 0x40011003, i r2, i r3, i r4, i r5, p r0, p 1901, p 0, p 0) p .s'
    Pop $skipButton
    SendMessage $HWNDPARENT 0x31 0 0 $1 ; WM_GETFONT
    SendMessage $skipButton 0x30 $1 1 ; WM_SETFONT
  FunctionEnd

  ; Reads what setup mode writes: percent ($R3), text ($R4), its log file, and
  ; "skip" ($R9) while the download can be skipped.
  Function readSetupStatus
    StrCpy $R4 ""
    ClearErrors
    FileOpen $R5 $setupStatus r
    ${IfNot} ${Errors}
      FileReadUTF16LE $R5 $R3
      FileReadUTF16LE $R5 $R4
      FileReadUTF16LE $R5 $setupLog
      FileReadUTF16LE $R5 $R9
      FileClose $R5
      ${TrimNewLines} $R3 $R3
      ${TrimNewLines} $R4 $R4
      ${TrimNewLines} $setupLog $setupLog
      ${TrimNewLines} $R9 $R9
    ${EndIf}
    ClearErrors
  FunctionEnd

  ; A function, because NSIS moves the progress bar itself while it runs a section.
  Function runAppSetup
    StrCpy $setupStatus "$PLUGINSDIR\setup-status.txt"
    SetDetailsPrint textonly
    DetailPrint "Preparing Interview Assistant..."
    FindWindow $R6 "#32770" "" $HWNDPARENT
    GetDlgItem $R6 $R6 1004
    SendMessage $R6 0x402 0 0 ; PBM_SETPOS: restart the bar for the download

    ; Not on the command line, which other programs can read. The app saves the key.
    System::Call 'kernel32::SetEnvironmentVariable(t "INSTALLER_GROQ_KEY", t "$groqKey")'
    ${StdUtils.ExecShellWaitEx} $R0 $setupProcess "$appExe" "open" '--setup "--setup-status=$setupStatus"'
    System::Call 'kernel32::SetEnvironmentVariable(t "INSTALLER_GROQ_KEY", p 0)'
    StrCpy $R1 1
    ${If} $R0 == "ok"
      StrCpy $setupProcess $setupProcess "" 6 ; "hProc:0000ABCD"
      StrCpy $setupProcess "0x$setupProcess"
      ${Do}
        System::Call 'kernel32::WaitForSingleObject(p $setupProcess, i 500) i .R0'
        StrCpy $R7 $R3
        StrCpy $R8 $R4
        Call readSetupStatus
        ${If} $R4 != ""
        ${AndIf} $R4 != $R8
          DetailPrint "$R4"
          ${If} $R3 != ""
            IntOp $R7 $R3 * 300 ; the bar runs to 30000
            SendMessage $R6 0x402 $R7 0
          ${EndIf}
        ${EndIf}
        ${If} $R9 == "skip"
          ShowWindow $skipButton ${SW_SHOW}
        ${Else}
          ShowWindow $skipButton ${SW_HIDE}
        ${EndIf}
        SendMessage $skipButton 0xF0 0 0 $R7 ; BM_GETCHECK
        ${If} $R7 = 1
          EnableWindow $skipButton 0
          FileOpen $R7 "$setupStatus.skip" w ; the app looks for this file
          FileClose $R7
        ${EndIf}
      ${LoopWhile} $R0 = 258 ; WAIT_TIMEOUT: still running
      ${If} $R0 = 0 ; it ended; anything else means the wait failed
        System::Call 'kernel32::GetExitCodeProcess(p $setupProcess, *i .R1)'
      ${EndIf}
      System::Call 'kernel32::CloseHandle(p $setupProcess)'
    ${EndIf}

    ShowWindow $skipButton ${SW_HIDE}

    ${If} $R1 <> 0
    ${AndIf} $R1 <> 3 ; the user skipped the download
      ${If} $R4 == ""
        StrCpy $R4 "The final test of Interview Assistant could not run. An antivirus program may be blocking it."
      ${EndIf}
      ${If} $setupLog != ""
        StrCpy $R4 "$R4$\r$\n$\r$\nDetails: $setupLog"
      ${EndIf}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$R4" /SD IDOK
      ${If} ${Silent}
        SetErrorLevel $R1
      ${EndIf}
    ${EndIf}
    SetDetailsPrint none
  FunctionEnd
!macroend

!macro customInstall
  Call runAppSetup
!macroend

!endif
