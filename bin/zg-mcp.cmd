@echo off
rem zg MCP stdio entry shim.
rem Why: DSH 在 Windows 上经 `cmd /d /s /c` 起 stdio MCP server，且每个参数各自加引号，
rem 所以子命令/参数必须收在垫片里，配置只写 command = "zg-mcp"、args = []。
rem 2026-12-02: zg 0.3.x 的 CLI 改成 flag 形式，旧写法 `zg server --stdio` 会打印帮助并退出
rem （客户端于是无限重连）。正确形式是 `zg --server --stdio`。
zg --server --stdio --mcp-toolset full %*
