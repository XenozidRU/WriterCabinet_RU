; ============================================================================
; «Кабинет Кабира» — кастомизация NSIS-установщика (electron-builder).
;
; Файл: app/build/installer.nsh
;   electron-builder подхватывает его автоматически как build/installer.nsh
;   (см. NsisTarget.js: getResource(options.include, "installer.nsh")).
;   Файл компилируется ПЕРЕД содержимым installer.nsi, но ПОСЛЕ заголовка
;   (StdUtils.nsh и пр.), поэтому StdUtils уже доступен, а MUI2 нужно
;   подключить самим (в installer.nsi он подключается позже; у MUI2 есть
;   guard MUI_INCLUDED, повторное подключение безопасно).
;
; Что делает:
;
;  1. Принудительно включает per-user установку (макрос customInstallmode):
;     приложение рассчитано на одного пользователя, страница выбора
;     «Для всех пользователей / Только для меня» пропускается.
;
;  2. Добавляет страницу «Место хранения данных» после страницы выбора папки
;     приложения (хук customPageAfterChangeDir): пользователь указывает каталог,
;     где приложение будет хранить базу данных (library.db), обложки и копии.
;
;  3. При установке (макрос customInstall) записывает выбранный путь в файл-
;     указатель:  %APPDATA%\kabir-cabinet-pointer.txt
;     Кодировка — UTF-16LE без BOM (в NSIS 3.04 нет FileWriteUTF8; проверка
;     experimentem), содержимое — только абсолютный путь без кавычек.
;     Приложение читает этот файл при запуске (src/main/main.js);
;     если файла указателя нет — используется каталог по умолчанию
;     %APPDATA%\kabir-cabinet.
;
;  4. Тихая установка: параметр /DATA=<путь> имеет приоритет над всем
;     (кавычки необязательны). Пример:  setup.exe /S /DATA=D:\KabirData
;     Разбор — из полной командной строки (StdUtils.GetAllParameters),
;     по образцу макроса GetDParameter самого electron-builder.
;
; Проверенные экспериментально особенности NSIS 3.04:
;   - FileOpen не принимает флагов кодировок; для UTF-16LE используются
;     FileWriteUTF16LE / FileReadUTF16LE (работают только в Unicode-сборке;
;     electron-builder по умолчанию передаёт команду «Unicode true»);
;   - StrCpy dest src len start: третий аргумент — длина, четвёртый — позиция
;     начала; пустая длина означает «до конца строки».
; ============================================================================

; ---- Per-user режим установки (пропуск страницы «Для всех / Для меня») ----
; Макрос определяется для обеих сборок (установщик и деинсталлятор):
; приложение всегда устанавливается per-user, деинсталлятор следует за ним.
; Хук вызывается в multiUserUi.nsh ПОСЛЕ сброса флагов принудительного
; режима, поэтому установка $isForceCurrentInstall здесь имеет смысл.
!macro customInstallmode
  StrCpy $isForceCurrentInstall "1"
!macroend

!ifndef BUILD_UNINSTALLER

  !include MUI2.nsh   ; guard MUI_INCLUDED; даёт LogicLib, nsDialogs, MUI_HEADER_TEXT

  Var KabirDataDirPath     ; итоговый путь к каталогу данных
  Var KabirDataInputCtrl   ; handle поля ввода пути
  Var KabirDataPageWnd     ; handle диалога страницы

  ; ------------------------------------------------------------------
  ; Разбор параметра /DATA= (образец: GetDParameter в multiUser.nsh
  ; electron-builder — окно сравнения 6 символов, «/DATA=»).
  ; Семантика значений (проверена тестами scripts/nsis-data-param-test.nsi):
  ;   /DATA=D:\KabirData            — значение до первого пробела;
  ;   /DATA="D:\Kabir Data"         — в кавычках, пробелы допустимы;
  ;   "/DATA=D:\Kabir Data"         — кавычки вокруг всего параметра
  ;     (типично для PowerShell/cmd), кавычки снимаются.
  ; ------------------------------------------------------------------
  !macro GetDataParameter outVar
    Push $R8
    Push $R9
    Push $R7
    Push $R6
    Push $R5
    Push $R4

    ; Полная командная строка (включая /DATA=, который NSIS не обрабатывает сам)
    ${StdUtils.GetAllParameters} $R8 "0"

    StrCpy $R9 ""          ; маркер «не найдено» / затем: позиция начала значения
    StrLen $R4 $R8         ; длина командной строки

    ; --- Фаза 1: поиск «/DATA=» или «/data=» (окно 6 символов) ---
    IntOp $R7 $R4 - 6      ; последняя возможная позиция начала окна
    StrCpy $R6 0
    ${Do}
      StrCpy $R5 $R8 6 $R6
      ${If} $R5 == "/DATA="
      ${OrIf} $R5 == "/data="
        IntOp $R6 $R6 + 6
        StrCpy $R9 $R6     ; найдено: $R9 = позиция начала значения
        ${Break}
      ${EndIf}
      IntOp $R6 $R6 + 1
    ${LoopUntil} $R6 > $R7

    ${If} $R9 != ""
      ; --- Фаза 2а: кавычки вокруг всего параметра?  "/DATA=..." ---
      IntOp $R6 $R9 - 6    ; позиция символа «/»
      StrCpy $R5 "0"       ; режим кавычек: 1 — искать закрывающую кавычку
      ${If} $R6 > 0
        IntOp $R7 $R6 - 1
        StrCpy $R7 $R8 1 $R7   ; символ перед «/» (в $R7, чтобы не потерять флаг в $R5)
        ${If} $R7 == '"'
          StrCpy $R5 "1"
        ${EndIf}
      ${EndIf}

      ; --- Фаза 2б: значение в кавычках?  /DATA="..." ---
      ${If} $R5 == "0"
        ${If} $R9 < $R4
          StrCpy $R5 $R8 1 $R9
          ${If} $R5 == '"'
            IntOp $R9 $R9 + 1
            StrCpy $R5 "1"
          ${EndIf}
        ${EndIf}
      ${EndIf}

      ; --- Фаза 2в: поиск конца значения ($R4 = позиция конца) ---
      StrLen $R7 $R8
      StrCpy $R6 $R9       ; сохранить позицию начала значения ($R9 — курсор скана)
      ${If} $R5 == "1"
        ; до ближайшей кавычки (или до конца строки)
        ${Do}
          ${If} $R9 >= $R7
            StrCpy $R4 $R9
            ${Break}
          ${EndIf}
          StrCpy $R5 $R8 1 $R9
          ${If} $R5 == '"'
            StrCpy $R4 $R9
            ${Break}
          ${EndIf}
          IntOp $R9 $R9 + 1
        ${Loop}
      ${Else}
        ; до ближайшего пробела (или до конца строки)
        ${Do}
          ${If} $R9 >= $R7
            StrCpy $R4 $R9
            ${Break}
          ${EndIf}
          StrCpy $R5 $R8 1 $R9
          ${If} $R5 == " "
            StrCpy $R4 $R9
            ${Break}
          ${EndIf}
          IntOp $R9 $R9 + 1
        ${Loop}
      ${EndIf}

      ; --- Извлечь значение: $R8[позиция $R6, длина $R4-$R6] ---
      IntOp $R7 $R4 - $R6
      StrCpy $R9 $R8 $R7 $R6
    ${EndIf}

    StrCpy ${outVar} $R9
    Pop $R4
    Pop $R5
    Pop $R6
    Pop $R7
    Pop $R9
    Pop $R8
  !macroend

  ; ------------------------------------------------------------------
  ; Страница «Место хранения данных» — вставляется после страницы
  ; выбора папки приложения (хук customPageAfterChangeDir в
  ; assistedInstaller.nsh, между MUI_PAGE_DIRECTORY и MUI_PAGE_INSTFILES).
  ; ------------------------------------------------------------------
  !macro customPageAfterChangeDir
    PageEx custom
      PageCallbacks KabirDataPageShow KabirDataPageLeave
      Caption " "
    PageExEnd
  !macroend

  Function KabirDataPageShow
    !insertmacro MUI_HEADER_TEXT "Место хранения данных" "Выберите папку, в которой приложение будет хранить данные"

    ; По умолчанию: %APPDATA%\kabir-cabinet; если есть файл-указатель — читаем его
    StrCpy $KabirDataDirPath "$APPDATA\kabir-cabinet"
    IfFileExists "$APPDATA\kabir-cabinet-pointer.txt" 0 kabirDataNoPointer
      FileOpen $R0 "$APPDATA\kabir-cabinet-pointer.txt" r
      IfErrors kabirDataNoPointer 0
      FileReadUTF16LE $R0 $R1
      FileClose $R0
      StrLen $R2 $R1
      ${If} $R2 > 0
        StrCpy $KabirDataDirPath $R1
      ${EndIf}
    kabirDataNoPointer:

    nsDialogs::Create 1018
    Pop $KabirDataPageWnd

    ${NSD_CreateLabel} 0u 0u 300u 56u "База данных, обложки и резервные копии$\r$\nбудут храниться в этой папке.$\r$\nПо умолчанию: %APPDATA%\kabir-cabinet"
    Pop $R0

    ${NSD_CreateText} 0u 60u 300u 20u $KabirDataDirPath
    Pop $KabirDataInputCtrl

    nsDialogs::Show
  FunctionEnd

  Function KabirDataPageLeave
    ${NSD_GetText} $KabirDataInputCtrl $KabirDataDirPath

    ; Проверка: путь должен быть абсолютным (X:\... или \\server\share)
    ${If} $KabirDataDirPath == ""
      MessageBox MB_OK|MB_ICONEXCLAMATION "Укажите путь к папке данных.$\r$\nНапример: D:\KabirData"
      Abort
    ${EndIf}

    StrCpy $R0 $KabirDataDirPath 1       ; первый символ
    StrCpy $R1 $KabirDataDirPath 1 1     ; второй символ
    StrCpy $R2 $KabirDataDirPath 1 2     ; третий символ

    ${If} $R0 == "\"
    ${AndIf} $R1 == "\"
      ; UNC-путь (\\server\share) — подходит
    ${ElseIf} $R1 == ":"
    ${AndIf} $R2 == "\"
      ; Путь на диске (D:\...) — подходит
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "Путь должен быть абсолютным:$\r$\nнапример D:\KabirData или \\server\share"
      Abort
    ${EndIf}
  FunctionEnd

  ; ------------------------------------------------------------------
  ; Запись файла-указателя после копирования файлов (хук customInstall
  ; в installSection.nsh вызывается после installApplicationFiles).
  ; Приоритет: /DATA= из командной строки > значение со страницы >
  ; существующий указатель (переустановка без параметров) > каталог
  ; по умолчанию.
  ; ------------------------------------------------------------------
  !macro customInstall
    StrCpy $R0 ""
    !insertmacro GetDataParameter $R0
    ${If} $R0 != ""
      StrCpy $KabirDataDirPath $R0        ; /DATA= — высший приоритет
    ${EndIf}

    ${If} $KabirDataDirPath == ""
      ; Тихая установка без /DATA=: сохраняем существующий указатель
      ; (или берём каталог по умолчанию)
      StrCpy $KabirDataDirPath "$APPDATA\kabir-cabinet"
      IfFileExists "$APPDATA\kabir-cabinet-pointer.txt" 0 kabirInstallWritePtr
        FileOpen $R0 "$APPDATA\kabir-cabinet-pointer.txt" r
        IfErrors kabirInstallWritePtr 0
        FileReadUTF16LE $R0 $R1
        FileClose $R0
        ${If} $R1 != ""
          StrCpy $KabirDataDirPath $R1
        ${EndIf}
      kabirInstallWritePtr:
    ${EndIf}

    ; Создаём каталог (CreateDirectory создаёт и промежуточные каталоги)
    CreateDirectory "$KabirDataDirPath"
    IfErrors kabirInstallDirFail 0

    ; ---- Запись файла-указателя (устойчиво; отладка №6, усиление 0.4.10) ----
    ; На машине заказчика FileOpen … w к указателю падал при каждой установке:
    ; файл, вероятно, блокировался антивирусом/индексатором либо был занят.
    ; Делаем до 6 попыток с паузой 1 с; между попытками пробуем удалить файл
    ; (если он не заблокирован — Delete безобидно падает при захвате). Если
    ; записать так и не удалось, но существующий указатель уже ведёт на тот же
    ; каталог (тихая переустановка), ошибку НЕ показываем — данные на месте.
    ; Иначе сообщаем честно (инцидент 22.12.2026: переименование папки данных
    ; + захват файла → указатель остался на старом пути; исправлен вручную).
    StrCpy $R2 "$APPDATA\kabir-cabinet-pointer.txt"
    StrCpy $R3 0
  kabirPtrLoop:
    IntOp $R3 $R3 + 1
    FileOpen $R0 $R2 w
    IfErrors 0 kabirPtrWrite
    ${If} $R3 == 6
      Goto kabirPtrFail
    ${EndIf}
    Sleep 1000
    ClearErrors
    Delete $R2
    Goto kabirPtrLoop
  kabirPtrWrite:
    FileWriteUTF16LE $R0 $KabirDataDirPath
    FileClose $R0
    Goto kabirInstallDone

  kabirPtrFail:
    ; Записать не удалось. Если существующий указатель уже содержит нужный путь
    ; (переустановка в тот же каталог) — это не ошибка, диалог не показываем.
    StrCpy $R1 ""
    ClearErrors
    FileOpen $R0 $R2 r
    IfErrors kabirPtrNoExisting 0
    FileReadUTF16LE $R0 $R1
    FileClose $R0
    ${If} $R1 == $KabirDataDirPath
      Goto kabirInstallDone
    ${EndIf}
    ${If} $R1 == ""
      MessageBox MB_OK|MB_ICONEXCLAMATION "Не удалось записать файл-указатель каталога данных:$\r$\n$R2$\r$\nПриложение будет использовать каталог по умолчанию: %APPDATA%\kabir-cabinet"
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "Не удалось обновить файл-указатель каталога данных:$\r$\n$R2$\r$\nПриложение продолжит использовать прежний каталог данных:$\r$\n$R1"
    ${EndIf}
    Goto kabirInstallDone

  kabirPtrNoExisting:
    MessageBox MB_OK|MB_ICONEXCLAMATION "Не удалось записать файл-указатель каталога данных:$\r$\n$R2$\r$\nПриложение будет использовать каталог по умолчанию: %APPDATA%\kabir-cabinet"
    Goto kabirInstallDone

    kabirInstallDirFail:
    MessageBox MB_OK|MB_ICONEXCLAMATION "Не удалось создать каталог данных:$\r$\n$KabirDataDirPath$\r$\nПроверьте путь и права доступа, затем установите приложение заново."
    Abort

    kabirInstallDone:
  !macroend

!endif