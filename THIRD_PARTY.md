# wxdesk-fnos 第三方组件与权利说明

wxdesk-fnos 是独立的社区项目，与腾讯、飞牛和 LinuxServer.io 均无隶属关系，也未获得这些组织的官方背书。

## 项目原创代码

Copyright (c) 2026 wxdesk-fnos contributors

项目自行编写的飞牛应用脚本、网关、网页界面、macOS 客户端、构建脚本及测试采用 [MIT 许可证](LICENSE)。分发这些代码的副本或实质性部分时，请保留版权和许可声明。第三方组件沿用各自的许可条款。

## 目录选择器

目录选择器包含 `@trimjs/web-app` 0.7.0，版权归 `@trimjs/web-app contributors` 所有。其发布包的 README 标明采用 MIT 许可证。完整的版权和许可声明见 [THIRD-PARTY-NOTICES.txt](tools/picker/THIRD-PARTY-NOTICES.txt)。

[构建脚本](tools/picker/build.mjs) 会将上述声明写入 `fpk/app/gateway/site/picker.js` 的文件头。重新打包或单独分发该脚本时，请保留此声明。

构建使用 `esbuild` 0.28.2 及对应平台的 `@esbuild/*` 软件包，均采用 MIT 许可证。它们仅用于构建，版本和许可信息见 [依赖锁定文件](tools/picker/package-lock.json)。

## 外部镜像与微信客户端

飞牛应用运行时使用 LinuxServer.io 维护的 [linuxserver/weixin 镜像](https://docs.linuxserver.io/images/docker-weixin/)。[镜像管理脚本](fpk/cmd/wximage.py) 指定镜像摘要，并在本机缺少该镜像时通过 Docker 拉取。项目源码与 FPK 均不包含镜像或微信客户端安装包。镜像及其中各软件组件分别适用其权利人规定的许可条款。

[微信 Linux 版](https://linux.weixin.qq.com/) 是腾讯的专有软件。微信、Weixin、WeChat 等名称、商标和标识的相关权利归腾讯及相应权利人所有。使用客户端须遵守腾讯提供的[微信软件许可及服务协议](https://weixin.qq.com/agreement?lang=zh_CN)。本项目的 MIT 许可证不授予微信客户端的复制、修改、再分发权或任何第三方商标权。
