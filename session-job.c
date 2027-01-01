// gcc -municode -Os -Wall -Wextra -s session-job.c -o session-job.exe
// gcc -municode -Os -Wall -Wextra -s -DFASTSH_PTY -D_WIN32_WINNT=0x0A00 session-job.c -o session-pty.exe
// session-job.exe <Pi pid> <absolute shell path> [arguments...]
// session-pty.exe <Pi pid> <cols> <rows> <absolute shell path> [arguments...]
// Git Bash can reparent grandchildren. A PID tree walk misses them, so put
// this launcher in a kill-on-close job *before* starting the shell.
#define WIN32_LEAN_AND_MEAN
#ifdef FASTSH_PTY
#include "conpty.h"
#endif
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

int fail(const char *what) {
    fprintf(stderr, "session-job: %s (Windows error %lu)\n", what, GetLastError());
    return 125;
}

int wmain(int argc, wchar_t **argv) {
#ifdef FASTSH_PTY
    const int first = 4;
#else
    const int first = 2;
#endif
    if (argc <= first) return 125;
    HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, wcstoul(argv[1], NULL, 10));
    if (!parent) return fail("open Pi process");
    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) return fail("create job");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = {0};
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info, sizeof(info)) ||
        !AssignProcessToJobObject(job, GetCurrentProcess())) return fail("configure job");

    // Preserve Node's Windows argument quoting verbatim after the launcher and PID.
    wchar_t *line = GetCommandLineW();
    if (*line == L'"') {
        line = wcschr(line + 1, L'"');
        if (!line) return 125;
        line++;
    } else line += wcscspn(line, L" \t");
    for (int i = 1; i < first; ++i) {
        line += wcsspn(line, L" \t");
        line += wcscspn(line, L" \t");
    }
    line += wcsspn(line, L" \t");
#ifdef FASTSH_PTY
    COORD size = {(SHORT)wcstol(argv[2], NULL, 10), (SHORT)wcstol(argv[3], NULL, 10)};
    return run_terminal(parent, size, argv[first], line);
#else
    STARTUPINFOW si = {0};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    PROCESS_INFORMATION child = {0};
    if (!CreateProcessW(argv[2], line, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &child))
        return fail("launch shell");
    CloseHandle(child.hThread);
    HANDLE handles[] = {child.hProcess, parent};
    DWORD code = 125;
    if (WaitForMultipleObjects(2, handles, FALSE, INFINITE) == WAIT_OBJECT_0)
        GetExitCodeProcess(child.hProcess, &code);
    // The launcher's non-inherited job handle closes on normal exit or forced kill.
    return (int)code;
#endif
}
