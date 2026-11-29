# 播放事件诊断

当真实设备的问题不能在开发机复现时，可在房间网址加上`?playbackDebug=1`后刷新。例如：

```text
https://icinema.site/rooms/1?playbackDebug=1
```

若网址已有其他查询参数，改用`&playbackDebug=1`。在Safari的Web检查器控制台筛选`[iCinema playback]`，复现约10秒并复制这些记录。测试后移除参数并刷新即可关闭，不需要安装软件。

记录包括媒体状态变化、等待/跳转/播放/暂停事件、播放命令、播放失败名称、当前进度、就绪状态及真实缓冲区间。不会记录媒体URL、账号、登录令牌或聊天内容，也不会上传这些诊断记录。正常访问默认关闭。

`health=stalling`的`reason`可区分`video:seeking`、`video:waiting:confirmed`等路径。`paused`反映真实媒体元素是否暂停，`currentTime`的连续变化用于判断是否真实停滞；长缓冲条只说明有数据，不足以单独判定解码和播放正常。
