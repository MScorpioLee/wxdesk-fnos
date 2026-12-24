# 微信工作台 · wxdesk-fnos

在飞牛 NAS 上运行一个 Linux 微信窗口，从飞牛桌面、macOS 或浏览器操作它。聊天资料和附件主要保存在 NAS，电脑只下载你选中的文件。

**0.2.4 是未签名的自测版。** 本地已用模拟服务验证安装流程、共享连接和文件传输。飞牛实机安装、容器启动、扫码登录、中文输入和公网体验仍待验证。项目与腾讯和飞牛无隶属关系。

## 先装工作台，再装微信环境

1. 准备 x86-64 或 ARM64 的飞牛 NAS。需要 fnOS 1.2.0401 及以上、Node.js 22、系统 Python 3 和 setpriv。使用下方命令构建本地测试包。
2. 打开飞牛应用中心，选择「手动安装」。向导只需填写服务转发端口，默认 18790。首次安装工作台不会拉取微信镜像。
3. 在飞牛桌面打开工作台。管理员设置独立密码，选择或新建微信资料、收发文件、备份三个文件夹，授权并保存。
4. 在 NAS 上启用 Docker。在工作台点「开始安装」，按需下载约 1.1 GB 的镜像。页面显示实际下载量、速度、镜像层数和启动状态。可以关闭页面，保持工作台运行，之后再打开查看。
5. 画面就绪后，使用手机微信扫码。点「连接设备」为每台电脑单独生成一次性配对码。

![微信环境安装进度，使用模拟数据](docs/images/progress.png)

[完整安装与排查](docs/install.md) · [选目录](docs/images/storage.png) · [首次安装页面](docs/images/start.png) · [多端配对](docs/images/pairing.png)

## 访问与共享

| 入口 | 用途 |
| --- | --- |
| 飞牛桌面 | 绑定管理员、设置目录、安装环境、使用微信和管理会话 |
| 可信局域网 | Mac 客户端或浏览器直接打开工作台列出的私有 IPv4 地址，HTTP 没有加密 |
| 外网 | 必须使用 HTTPS 和 WSS，需单独部署[同机反向代理](docs/https-nginx.conf.example) |

所有端共用同一个窗口、鼠标、输入焦点和草稿。请避免同时在两台设备打字。管理员可以一键锁定全部会话。每台设备也可以单独锁定本端。Windows 目前通过浏览器访问。

## 权限和数据

- 本地测试包需要 root 生命周期权限。环境管理程序使用 NAS 本机 Docker 接口，负责指定镜像和本应用容器。Node.js 网关降权至专用应用用户运行，网关和微信容器均不挂载 Docker 套接字。安装前请审阅 [启动脚本](fpk/cmd/main) 和 [管理程序](fpk/cmd/wxengine.py)。
- 不要把转发端口映射到公网。请只配对本人信任的设备。每台已配对设备都能看到聊天内容、操作微信和收发文件。
- 文件上传至 NAS 后需在微信内手动选择并发送。备份目录仅作预留，尚无自动备份、还原或迁移功能。重要资料请另行备份。
- 本项目不打包微信客户端或镜像，不提供聊天协议接口。镜像固定到版本摘要，下载动作仅在 NAS 上进行。

## 从源码构建

安装 Node.js 22、Python 3.11 和飞牛 [fnpack](https://developer.fnnas.com/) 后，在仓库根目录运行以下命令。已包含编译好的目录选择器。

```sh
FNPACK=/path/to/fnpack bash tools/build-fpk.sh
```

产物位于 `dist/wxdesk-0.2.4.fpk`，附带 SHA-256 校验文件。只需在修改目录选择器后执行 `(cd tools/picker && npm ci && npm run build)`。

```sh
node --test --test-concurrency=1 tests/*.test.mjs tools/picker/picker.test.mjs
python3 -B -m unittest discover -s tests -p 'test_wx*.py'
```

测试使用临时目录、回环地址和模拟服务，不需要 Docker。请以普通用户运行，TLS 测试需要 OpenSSL。Apple 芯片 Mac 另可用 `bash tools/build-mac.sh` 构建 macOS 13 及以上客户端，`bash tools/test-mac.sh` 会打开临时窗口测试配对及收发文件。

## 开源许可

原创代码使用 [MIT](LICENSE)。微信、LinuxServer 镜像、目录选择器及其依赖各自适用原有条款，详见[第三方说明](THIRD_PARTY.md)。提交问题时请隐去登录二维码、配对码、Cookie、令牌、家庭网络地址和聊天内容。
