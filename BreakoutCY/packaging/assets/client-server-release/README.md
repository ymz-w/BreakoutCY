> 来自 [ymz-w/BreakoutCY](https://github.com/ymz-w/BreakoutCY)

# client-server-release —— 按客户端 / 服务器拆分

本目录由 `packaging/build_client_server_release.py` 生成，每次构建都会整体重建。
A 端与 B/C 端分成两半，各自按项目分目录。

```
client-A/                 所有 A 端静态文件
├── filebridge/ webheadless/ anovnc/ anovnc-limited/
├── no8021/ simlan/ pyedit/
├── #sharing/             受限版 AnoVNC + GeoGebra（入口 共享屏幕入口.html）
└── GeoGebra.ggb
server/                   所有 B/C 端程序
├── filebridge/{server-B,server-C}/ + README.md
└── WebHeadless/ anovnc/ no8021/ simlan/ ...
```

- `client-A/` 只放静态运行文件：不含 README、许可证、构建脚本、测试与 `dist/`（simlan 按旧规则不放入）。
  把需要的项目目录拷到安卓平板，用 `file://` 打开其中的 `index.html`。
- `server/` 放 Windows / Termux 服务端程序与启动脚本；不含客户端文件、测试/开发工具、
  `ab/` 等包装层、共享 `doc/` 与 `AGENTS.md`。各项目内附带的 README 说明安装与启动方式。
- 所有输出都不含运行日志、pid、status、`__pycache__`、Cookie/下载记录等运行态文件。
- 仅服务器端可用的项目（如 WebHeadless、simlan）在 `server/` 下也保留 Termux
  `setup-termux.sh` / 启动脚本；完整 Termux 一键包请使用 `termux-server-release/`。
