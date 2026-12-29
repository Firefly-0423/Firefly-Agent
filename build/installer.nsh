; Firefly 的 NSIS 定制：安装选项页、桌面快捷方式、开机自启，以及升级时保住用户放进安装目录的内容。
!include "nsDialogs.nsh"

; ---------------------------------------------------------------------------
; 升级保护（安装器和卸载器共用）
;
; 升级时旧版卸载器会 RMDir /r 整个安装目录，models/skills/prompts 里用户自己的文件会一起消失。
; 先把它们挪到安装目录旁边的暂存位置：
;   prompts、skills → .Firefly.content-preserve\（下次启动仅合并 prompts；旧 skills 原样冷存）
;   models          → .Firefly.models-preserve（新版装完后原样搬回）
; ---------------------------------------------------------------------------
!define FIREFLY_CONTENT_STASH "$INSTDIR\..\.Firefly.content-preserve"
!define FIREFLY_MODELS_STASH "$INSTDIR\..\.Firefly.models-preserve"


!macro FireflyStopPreservation REASON
  DetailPrint "Firefly content preservation stopped: ${REASON}"
  MessageBox MB_OK|MB_ICONSTOP "无法安全保留旧安装资料，本次更新已停止。请保留旧安装目录及旁边的恢复目录，退出运行中的流萤后重试。" /SD IDOK
  SetErrorLevel 14
  Quit
!macroend

; Access errors are not proof of absence. FileExists alone cannot distinguish them.
!macro FireflyProbePath PATH RESULT
  Push $0
  Push $1
  StrCpy $0 -1
  System::Call 'kernel32::GetFileAttributesW(w "${PATH}") i.r0 ?e'
  Pop $1
  ${If} $0 == -1
  ${AndIf} $1 != 2
  ${AndIf} $1 != 3
    !insertmacro FireflyStopPreservation "path unverified"
  ${EndIf}
  StrCpy ${RESULT} $0
  Pop $1
  Pop $0
!macroend

!macro FireflyVerifiedRename SOURCE TARGET
  Push $R0
  Push $R1
  !insertmacro FireflyProbePath "${TARGET}" $R1
  ${If} $R1 != -1
    !insertmacro FireflyStopPreservation "destination exists"
  ${EndIf}
  ClearErrors
  Rename "${SOURCE}" "${TARGET}"
  ${If} ${Errors}
    !insertmacro FireflyStopPreservation "rename failed"
  ${EndIf}
  !insertmacro FireflyProbePath "${SOURCE}" $R0
  !insertmacro FireflyProbePath "${TARGET}" $R1
  ${If} $R0 != -1
  ${OrIf} $R1 == -1
    !insertmacro FireflyStopPreservation "rename not verified"
  ${EndIf}
  Pop $R1
  Pop $R0
!macroend

; Recoveries are separate siblings, never a directory scanned by the app. Keep the old bytes
; intact if there is still a stash from a previous installation attempt.
!macro FireflyArchivePriorStash STASH
  Push $R7
  Push $R8
  Push $R9
  !insertmacro FireflyProbePath "${STASH}" $R7
  ${If} $R7 != -1
    ClearErrors
    GetFullPathName $R8 "$INSTDIR\.."
    GetTempFileName $R9 "$R8"
    ${If} ${Errors}
    ${OrIf} $R9 == ""
      !insertmacro FireflyStopPreservation "recovery location unavailable"
    ${EndIf}
    !insertmacro FireflyVerifiedRename "${STASH}" "$R9.Firefly-recovery"
    Delete "$R9" ; only the empty marker allocated by GetTempFileName
  ${EndIf}
  Pop $R9
  Pop $R8
  Pop $R7
!macroend

!macro FireflyStashUserContent
  Push $R2
  Push $R3
  Push $R4
  !insertmacro FireflyProbePath "$INSTDIR\prompts" $R2
  !insertmacro FireflyProbePath "$INSTDIR\skills" $R3
  !insertmacro FireflyProbePath "$INSTDIR\models" $R4
  ${If} $R2 != -1
  ${OrIf} $R3 != -1
    !insertmacro FireflyArchivePriorStash "${FIREFLY_CONTENT_STASH}"
    ClearErrors
    CreateDirectory "${FIREFLY_CONTENT_STASH}"
    ${If} ${Errors}
      !insertmacro FireflyStopPreservation "cannot reserve handoff"
    ${EndIf}
    ${If} $R2 != -1
      !insertmacro FireflyVerifiedRename "$INSTDIR\prompts" "${FIREFLY_CONTENT_STASH}\prompts"
    ${EndIf}
    ${If} $R3 != -1
      !insertmacro FireflyVerifiedRename "$INSTDIR\skills" "${FIREFLY_CONTENT_STASH}\skills"
    ${EndIf}
  ${EndIf}
  ${If} $R4 != -1
    !insertmacro FireflyArchivePriorStash "${FIREFLY_MODELS_STASH}"
    !insertmacro FireflyVerifiedRename "$INSTDIR\models" "${FIREFLY_MODELS_STASH}"
  ${EndIf}
  Pop $R4
  Pop $R3
  Pop $R2
!macroend

!macro FireflyRestoreModels
  Push $R2
  !insertmacro FireflyProbePath "${FIREFLY_MODELS_STASH}" $R2
  ${If} $R2 != -1
    ClearErrors
    CreateDirectory "$INSTDIR"
    ${If} ${Errors}
      !insertmacro FireflyStopPreservation "cannot restore models directory"
    ${EndIf}
    !insertmacro FireflyVerifiedRename "${FIREFLY_MODELS_STASH}" "$INSTDIR\models"
  ${EndIf}
  Pop $R2
!macroend

!ifndef BUILD_UNINSTALLER
; ---------------------------------------------------------------------------
; 安装器
; ---------------------------------------------------------------------------
Var FireflyShortcutBox
Var FireflyAutostartBox
Var FireflyWantsShortcut
Var FireflyWantsAutostart
Var FireflyAutostartJson


; Before invoking even an already released uninstaller, make sure the protected source
; and the path that uninstaller would delete are the same.
!macro FireflyRequireRegisteredRoot ROOT
  Push $R5
  Push $R6
  ReadRegStr $R6 ${ROOT} "${UNINSTALL_REGISTRY_KEY}" UninstallString
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ${If} $R6 == ""
      ReadRegStr $R6 ${ROOT} "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ${EndIf}
  !endif
  ${If} $R6 != ""
    ReadRegStr $R5 ${ROOT} "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $R5 == ""
      !insertmacro FireflyStopPreservation "previous install root unknown"
    ${EndIf}
    ClearErrors
    GetFullPathName $R5 "$R5"
    GetFullPathName $R6 "$INSTDIR"
    ${If} ${Errors}
    ${OrIf} $R5 != $R6
      !insertmacro FireflyStopPreservation "upgrade must stay in the registered install root"
    ${EndIf}
  ${EndIf}
  Pop $R6
  Pop $R5
  ClearErrors
!macroend

!macro FireflyPrepareUpgrade
  !insertmacro FireflyRequireRegisteredRoot SHCTX
  ; electron-builder also invokes the current-user uninstaller when installing for all users.
  ${If} $installMode == "all"
    !insertmacro FireflyRequireRegisteredRoot HKCU
  ${EndIf}
  !insertmacro FireflyStashUserContent
!macroend

; Only 1.2.x may hand off launch preferences through the legacy profile.
!searchparse "${VERSION}" "" FIREFLY_INSTALL_MAJOR "." FIREFLY_INSTALL_MINOR "."


!macro customPageAfterChangeDir
  Page custom FireflyOptionsShow FireflyOptionsRead
  ; Chain electron-builder's pre-install path normalization before protecting the old root.
  !ifdef MUI_PAGE_CUSTOMFUNCTION_PRE
    !define FIREFLY_PREVIOUS_INSTFILES_PRE "${MUI_PAGE_CUSTOMFUNCTION_PRE}"
    !undef MUI_PAGE_CUSTOMFUNCTION_PRE
  !endif
  !define MUI_PAGE_CUSTOMFUNCTION_PRE FireflyBeforeInstallFiles
  Function FireflyBeforeInstallFiles
    !ifdef FIREFLY_PREVIOUS_INSTFILES_PRE
      Call ${FIREFLY_PREVIOUS_INSTFILES_PRE}
      !undef FIREFLY_PREVIOUS_INSTFILES_PRE
    !endif
    !insertmacro FireflyPrepareUpgrade
  FunctionEnd
!macroend

; 在选项页的第 TOP 行放一个复选框，句柄存进 HANDLE，初始状态由 MARK（Check / Uncheck）决定。
!macro FireflyOptionBox TOP LABEL HANDLE MARK
  ${NSD_CreateCheckbox} 0 ${TOP} 100% 12u "${LABEL}"
  Pop ${HANDLE}
  ${NSD_${MARK}} ${HANDLE}
!macroend

; 选项页：桌面快捷方式默认勾选，开机自启默认不勾。
Function FireflyOptionsShow
  nsDialogs::Create 1018
  Pop $0
  StrCmp $0 "error" 0 +2
    Abort
  ${NSD_CreateLabel} 0 0 100% 24u "安装选项"
  Pop $0
  !insertmacro FireflyOptionBox 34u "创建桌面快捷方式" $FireflyShortcutBox Check
  !if "${FIREFLY_INSTALL_MAJOR}.${FIREFLY_INSTALL_MINOR}" == "1.2"
    !insertmacro FireflyOptionBox 56u "开机时自动启动 Firefly" $FireflyAutostartBox Uncheck
  !endif
  nsDialogs::Show
FunctionEnd

Function FireflyOptionsRead
  ${NSD_GetState} $FireflyShortcutBox $FireflyWantsShortcut
  !if "${FIREFLY_INSTALL_MAJOR}.${FIREFLY_INSTALL_MINOR}" == "1.2"
    ${NSD_GetState} $FireflyAutostartBox $FireflyWantsAutostart
  !endif
FunctionEnd

; Assisted installer 26.15.3 requests UAC in its install section, after this hook.
; The unelevated outer process must not stage either root. Its elevated restart calls
; .onInit again; make the same per-machine selection as that section before moving data.
!macro customInit
  ${If} ${Silent}
    !ifdef INSTALL_MODE_PER_ALL_USERS
      ; The installer manifest requires administrator privileges before .onInit.
      !insertmacro FireflyPrepareUpgrade
    !else
      !ifdef ONE_CLICK
        !insertmacro FireflyPrepareUpgrade
      !else
        ${If} $hasPerMachineInstallation == "1"
          ${If} ${UAC_IsAdmin}
            !insertmacro setInstallModePerAllUsers
            !insertmacro FireflyPrepareUpgrade
          ${EndIf}
        ${Else}
          !insertmacro FireflyPrepareUpgrade
        ${EndIf}
      !endif
    !endif
  ${EndIf}
!macroend

!macro customInstall
  ; 新版安装器不写 models，把暂存的原样搬回即可。
  ClearErrors
  !insertmacro FireflyRestoreModels

  ${If} $FireflyWantsShortcut == ${BST_CHECKED}
    CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$DESKTOP\${SHORTCUT_NAME}.lnk" "${APP_ID}"
  ${EndIf}

  CreateShortCut "$SMPROGRAMS\${MENU_FILENAME}\卸载 ${PRODUCT_FILENAME}.lnk" "$INSTDIR\${UNINSTALL_FILENAME}" "" "$INSTDIR\${UNINSTALL_FILENAME}" 0

  !if "${FIREFLY_INSTALL_MAJOR}.${FIREFLY_INSTALL_MINOR}" == "1.2"
    ; 1.2 开机自启交给应用；1.3 不预写任何数据目录。
    StrCpy $FireflyAutostartJson "false"
    ${If} $FireflyWantsAutostart == ${BST_CHECKED}
      StrCpy $FireflyAutostartJson "true"
    ${EndIf}
    CreateDirectory "$APPDATA\Firefly-1.2.0"
    FileOpen $0 "$APPDATA\Firefly-1.2.0\installer-options.json" w
    FileWrite $0 "{$\"launchAtLogin$\":$FireflyAutostartJson}"
    FileClose $0
  !endif
!macroend
!endif

; ---------------------------------------------------------------------------
; 卸载器
; ---------------------------------------------------------------------------
!macro customUnInstall
  Delete "$SMPROGRAMS\${MENU_FILENAME}\卸载 ${PRODUCT_FILENAME}.lnk"
!macroend

; 新版安装器以 --updated 调起旧卸载器时，先暂存用户内容再清目录，清完把 models 搬回；
; prompts 等待合并；旧 skills 随整个暂存目录原样冷存。用户主动卸载（没有 --updated）时整个目录照常删除。
!macro customRemoveFiles
  SetOutPath "$TEMP"
  ${If} ${isUpdated}
    !insertmacro FireflyStashUserContent
    RMDir /r "$INSTDIR"
    !insertmacro FireflyRestoreModels
  ${Else}
    RMDir /r "$INSTDIR"
  ${EndIf}
!macroend
