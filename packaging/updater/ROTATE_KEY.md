# 更新签名换钥

WineFox 使用编译进程序的 Ed25519 公钥验证 Windows 安装包。旧私钥已丢失，新密钥从 8.8.1 开始使用，8.8.0 及更早客户端无法信任用它签发的安装包，需要手动安装 8.8.1 一次，之后可使用应用内更新。以下步骤供再次换钥时参考，请把版本号换成当次发布的版本。

## 维护者生成密钥

从仓库根目录执行。生成器需要 Python 和 `cryptography`，目标请选择仓库外、只有发布者能访问的新目录。

```powershell
$keyDir = Join-Path $env:USERPROFILE '.winefox\rotation-8.8.1'
python packaging/updater/gen_key.py --key-dir $keyDir
```

- `update.key` 是由口令加密的 OpenSSH Ed25519 私钥。`update.pass` 保存口令。
- 把私钥和口令各备份两份，保存到分开的离线加密介质或密钥库。检查备份能恢复，再妥善保管。
- 如使用 GitHub Actions 签名，在受保护的发布 Environment 中设置两个 Secret，`WINEFOX_UPDATE_PRIVATE_KEY` 保存私钥文件内容，`WINEFOX_UPDATE_KEY_PASSPHRASE` 保存口令。发布作业只把私钥写入该作业的临时目录，并把路径传给 `-KeyPath`。关闭命令回显，结束时清理临时签名材料。常规 CI 无需这些 Secret。
- 只把 `update.pub.b64` 的内容替换到仓库的 `packaging/updater/pubkey.b64`，提交公钥文件。可用 `python packaging/updater/check_private_keys.py` 检查暂存区。

## 重建并签发

1. 从更新过公钥的源码重建 Windows 安装包和便携版。请确认当前构建进程未设置 `WINE_FOX_UPDATE_PUBKEY` 测试覆盖。按照 [Windows 构建手册](../WINDOWS_BUILD_RUNBOOK.md)检查两个产物的版本与 SHA-256。
2. 用同一密钥为本次实际上传的安装包签发 `latest.json`。

   ```powershell
   .\packaging\updater\build-feed.ps1 -Tag v8.8.1 -KeyPath (Join-Path $keyDir 'update.key') -Notes 'WineFox 8.8.1'
   ```

3. 核对 `latest.json` 中的版本、字节数和下载文件名。签名绑定安装包的原始字节，任何重打包后都要重新签发清单并更新 `SHA256SUMS.txt`。
4. 发布者将匹配的安装包、便携版 ZIP、`SHA256SUMS.txt` 与 `latest.json` 一起上传到同一个 Release。旧客户端若长期显示无更新，请从 GitHub Releases 下载 新版安装包。

Ed25519 更新签名用于应用内校验。Windows 对安装器发布者的提示由 Authenticode 决定，使用更新签名后仍可能显示「未知发布者」。
