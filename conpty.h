#pragma once
#ifndef NTDDI_VERSION
#define NTDDI_VERSION 0x0A000006
#endif
#include <windows.h>
#include <stdio.h>

int fail(const char *what);

// Compiled into session-pty.exe only. Control data never shares the VT output
// stream: stdin = LE uint32 length + UTF-8, or zero + COORD for resize;
// stdout = VT bytes, stderr = size acknowledgments and launcher errors.
static HPCON console;
static HANDLE input_writer, output_reader;
static CRITICAL_SECTION console_lock;

static BOOL transfer(HANDLE h, void *data, DWORD length, BOOL write_mode) {
    BYTE *p = (BYTE *)data;
    while (length) {
        DWORD n = 0;
        BOOL ok = write_mode ? WriteFile(h, p, length, &n, NULL) : ReadFile(h, p, length, &n, NULL);
        if (!ok || !n) return FALSE;
        p += n;
        length -= n;
    }
    return TRUE;
}

// ConPTY requires synchronous pipes. Drain in parallel with input and teardown,
// including any final repaint sent during ClosePseudoConsole.
static DWORD WINAPI pump_output(void *unused) {
    (void)unused;
    BYTE block[16384];
    DWORD n;
    while (ReadFile(output_reader, block, sizeof(block), &n, NULL) && n) {
        if (!transfer(GetStdHandle(STD_OUTPUT_HANDLE), block, n, TRUE)) break;
    }
    CloseHandle(output_reader);
    return 0;
}

static void report_size(COORD size) {
    fprintf(stderr, "SIZE %d %d\n", size.X, size.Y);
    fflush(stderr);
}

static DWORD WINAPI pump_input(void *unused) {
    (void)unused;
    HANDLE from_pi = GetStdHandle(STD_INPUT_HANDLE);
    DWORD length;
    BYTE block[16384];
    while (transfer(from_pi, &length, sizeof(length), FALSE)) {
        if (!length) {
            COORD size;
            if (!transfer(from_pi, &size, sizeof(size), FALSE)) break;
            EnterCriticalSection(&console_lock);
            HRESULT hr = console ? ResizePseudoConsole(console, size) : E_HANDLE;
            LeaveCriticalSection(&console_lock);
            if (FAILED(hr)) fprintf(stderr, "ResizePseudoConsole failed (0x%08lx)\n", (DWORD)hr);
            else report_size(size);
        }
        while (length) {
            DWORD count = length < sizeof(block) ? length : sizeof(block);
            if (!transfer(from_pi, block, count, FALSE) || !transfer(input_writer, block, count, TRUE))
                goto done;
            length -= count;
        }
    }
done:
    CloseHandle(input_writer);
    return 0;
}

static int run_terminal(HANDLE parent, COORD size, wchar_t *shell, wchar_t *line) {
    HANDLE input_reader, output_writer;
    if (!CreatePipe(&input_reader, &input_writer, NULL, 0) ||
        !CreatePipe(&output_reader, &output_writer, NULL, 0)) return fail("create ConPTY pipes");
    InitializeCriticalSection(&console_lock);
    HRESULT hr = CreatePseudoConsole(size, input_reader, output_writer, 0, &console);
    if (FAILED(hr)) {
        fprintf(stderr, "CreatePseudoConsole failed (0x%08lx)\n", (DWORD)hr);
        return 125;
    }
    HANDLE reader = CreateThread(NULL, 0, pump_output, NULL, 0, NULL);
    if (!reader) return fail("start output pump");
    STARTUPINFOEXW si = {0};
    si.StartupInfo.cb = sizeof(si);
    // Explicit NULL handles let ConPTY supply the console devices instead of
    // Windows duplicating the launcher's redirected Node pipes into the child.
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &bytes);
    si.lpAttributeList = (LPPROC_THREAD_ATTRIBUTE_LIST)HeapAlloc(GetProcessHeap(), 0, bytes);
    if (!si.lpAttributeList || !InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &bytes) ||
        !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                                   console, sizeof(console), NULL, NULL)) return fail("attach ConPTY");
    PROCESS_INFORMATION child = {0};
    if (!CreateProcessW(shell, line, NULL, NULL, FALSE, EXTENDED_STARTUPINFO_PRESENT,
                        NULL, NULL, &si.StartupInfo, &child)) return fail("launch terminal shell");
    DeleteProcThreadAttributeList(si.lpAttributeList);
    HeapFree(GetProcessHeap(), 0, si.lpAttributeList);
    CloseHandle(child.hThread);
    CloseHandle(input_reader);
    CloseHandle(output_writer);
    report_size(size);
    HANDLE writer = CreateThread(NULL, 0, pump_input, NULL, 0, NULL);
    if (!writer) return fail("start input pump");
    HANDLE handles[] = {child.hProcess, parent};
    if (WaitForMultipleObjects(2, handles, FALSE, INFINITE) != WAIT_OBJECT_0) return 125;
    DWORD code = 125;
    GetExitCodeProcess(child.hProcess, &code);
    EnterCriticalSection(&console_lock);
    HPCON closing = console;
    console = NULL;
    LeaveCriticalSection(&console_lock);
    ClosePseudoConsole(closing);
    WaitForSingleObject(reader, 2000);
    // Exit closes the job, pending stdin read, and all other launcher handles.
    return (int)code;
}
