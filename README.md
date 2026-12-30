# NEKOPLAY Plugins Caomei

NEKOPLAY 第三方插件订阅。

## 订阅地址

在 NEKOPLAY 的「插件中心 → 订阅管理」添加：

```text
https://raw.githubusercontent.com/MinecraftYYDS/NEKOPLAY_PLUGINS_CAOMEI/main/index.json
```

## 插件

- **NEKOPLAY Connect**：通过自建中心服务器实现设备配对、跨设备控制、播放接力、离线续播、配置快照和账号迁移。需要支持相应插件底座接口的 NEKOPLAY 版本，以及自行运行的 NEKOPLAY Connect 服务端。

服务器运行后，在插件的「多端互联」页面填写服务器地址和一次性配对码。账号迁移需要 HTTPS。

## 更新索引

修改插件后运行 `python gen-index.py`。

本仓库采用 MIT License。
