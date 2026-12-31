> 来自 [ymz-w/BeakoutCY](https://github.com/ymz-w/BeakoutCY)

# release —— 项目完整发布包

本目录由 `packaging/build_project_release.py` 生成，每次构建都会整体重建。

每个项目一个文件夹，内部按 A/B 端展开：

* `client-A/`（以及 AnoVNC 的 `client-A-limited/`）—— 拷到安卓平板，用 `file://` 打开。
* `server-B/`（FileBridge 另有 `server-C/`）—— 拷到 Windows 或安卓 Termux，按项目 README 安装启动。
* `README.md` —— 项目说明。

不含 `AGENTS.md`、共享 `doc/`、测试与开发工具。需要单 A 端 / 只服务器端的扁平打包时，
使用 `client-server-release`；只需要能在 Termux 运行的服务器时，使用
`termux-server-release`。

## 项目列表

{{PROJECT_LIST}}
