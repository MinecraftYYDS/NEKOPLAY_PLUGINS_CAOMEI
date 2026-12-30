# NEKOPLAY Plugins Caomei

NEKOPLAY 第三方插件订阅。

## 订阅地址

在 NEKOPLAY 的「插件中心 → 订阅管理」添加：

```text
https://raw.githubusercontent.com/MinecraftYYDS/NEKOPLAY_PLUGINS_CAOMEI/main/index.json
```

## 插件

- **NEKOPLAY Connect**：多个设备共享一个播放会话、歌曲及队列，选择播放设备时自动切换声音输出，其他在线设备可以继续操作共享会话。支持设备配对、离线接管、配置快照和账号迁移。需要支持 `player.remote@3` 等插件底座接口的 NEKOPLAY 版本，以及支持统一播放会话的新版 NEKOPLAY Connect 服务端。

**0.2 升级顺序：** 先升级服务端（保留原数据目录），再更新所有客户端插件。旧版服务端不支持统一会话。

从 0.2.2 开始，如果当前播放设备离线，直接在原生播放设备面板点「这台设备」即可确认接管，尽可能恢复最后一次同步的歌曲及进度。如果连同步服务器也不可达，可以切回本机独立播放，在多端互联页面重新连接即可恢复同步；无需重新配对。此更新兼容 0.2 服务端。

服务器运行后，在插件的「多端互联」页面填写服务器地址和一次性配对码。账号迁移需要 HTTPS。

## 更新索引

修改插件后运行 `python gen-index.py`。

本仓库采用 MIT License。
