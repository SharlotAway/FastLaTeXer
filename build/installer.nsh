!macro customHeader
  !undef UNINSTALL_FILENAME
  !define UNINSTALL_FILENAME "uninstall.exe"
!macroend

!macro checkTeXLoomInstall ROOT
  ReadRegStr $R1 ${ROOT} "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $R1 != ""
    IfFileExists "$R1\${APP_EXECUTABLE_FILENAME}" texloom_confirm
    IfFileExists "$R1\FastLaTeXer.exe" texloom_confirm
  ${EndIf}
!macroend

!macro customInit
  ${IfNot} ${Silent}
  ${AndIfNot} ${UAC_IsInnerInstance}
    !insertmacro checkTeXLoomInstall HKCU
    !insertmacro checkTeXLoomInstall HKLM
    Goto texloom_continue
    texloom_confirm:
      ${If} $LANGUAGE == "2052"
        StrCpy $R2 "已检测到 TeXLoom（原 FastLaTeXer）安装。是否继续安装此版本？选择“否”会退出安装。"
      ${Else}
        StrCpy $R2 "TeXLoom (formerly FastLaTeXer) is already installed. Install this version over the existing installation? Choose No to cancel."
      ${EndIf}
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "$R2" IDYES texloom_continue
      Abort
    texloom_continue:
  ${EndIf}
!macroend
