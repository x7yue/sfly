# #810 真实应用走查的前后截图（只放图，不合入）

控制面加一台真实 Agent（tester-1），同一个库。改动前是 origin/dev b32a4b009，改动后是 impl/810-selected-summary（合了 dev 3a0d1cb35）；先用改动前的构建拍，再换成改动后的构建、重启控制面拍。#794 复看用的 demo-trade 0.1.1，场景「下单压测」：准备环境 → 压测下单（900 秒，声明了指标和图表）。地址带 `view=detail&node=load` 打开，选中压测下单。

- before/01、after/01：压测下单在执行中。
- after/02：第一次运行结束之后（成功）。
