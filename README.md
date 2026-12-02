# 双出口基准片的共享坏点与转运验收

视野以整数格列表表示。mount.flip 将 X 方向镜像。dead 是共同物理坏点集合，单次 accepted 是预约，received 才是下游真实入场。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
