# 🚀 FACEIT Ping Override — Pathfinder (v1.9.6) [DEPRECATED — Moved to V2]

<p align="center">
  <img src="pathfinder-upper.png" alt="Pathfinder Upper" width="128" />
</p>

<p align="center">
  <b>⚠️ サーバー固定（Ping Override）機能は V2（Windows アプリ版）へ移行しました</b><br>
  <b>Server Ping Override has moved to V2 (Windows WinDivert App)</b>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-1.9.6-lightgrey.svg" alt="Version 1.9.6" />
  <img src="https://img.shields.io/badge/manifest-MV3-blue.svg" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/community-CS2JP-red.svg" alt="CS2JP" />
  <img src="https://img.shields.io/badge/status-DEPRECATED%20(Use%20V2)-ef4444.svg" alt="Status Deprecated" />
</p>

---

> [!CAUTION]
> **【重要】この拡張機能の「ウラジオストク固定（Ping Override）」は FACEIT の仕様変更により動作しなくなりました。**
>
> FACEIT がサーバーの ping 測定をブラウザではなく **FACEIT アンチチート（`faceitservice.exe`）** 側に移行したため、Chrome / Edge 拡張機能だけではサーバー選択を制御できなくなっています。
>
> 👉 **ウラジオストク / ノボシビルスク固定を使う方は、新しい Windows アプリ版（V2）へ移行してください：**
> ### 🔗 **[zloybik/Only-Vladivostok-Server-Faceit-V2](https://github.com/zloybik/Only-Vladivostok-Server-Faceit-V2)**
> *（※ キュー保護 HUD・チャット自動翻訳・Discord リモート VETO などの補助機能は、V2 と併用して引き続き利用できます）*

> [!WARNING]
> **Notice (EN):** FACEIT moved server ping checks from the browser into **FACEIT Anti-Cheat (`faceitservice.exe`)**, so this browser extension can no longer control server selection.
> Please migrate to **V2 (Windows WinDivert GeoIP Relay)**: **[zloybik/Only-Vladivostok-Server-Faceit-V2](https://github.com/zloybik/Only-Vladivostok-Server-Faceit-V2)**

---

## 📖 概要 (Overview)

日本および極東アジアからFACEITをプレイする際、デフォルトでは遠方のシンガポール（SEA）やヨーロッパ中央サーバーに割り当てられ、高Ping（80ms〜150ms）に悩まされることがあります。

**Pathfinder (v1.x)** はブラウザ拡張機能として開発されましたが、FACEIT AC 側の仕様変更に伴い、**サーバー固定機能の本体は [Only-Vladivostok-Server-Faceit-V2](https://github.com/zloybik/Only-Vladivostok-Server-Faceit-V2) に移行** しました。このリポジトリはアーカイブとして残されています。

---

## 📥 V2 への移行方法 (Migrate to V2)

1. 新リポジトリ **[Only-Vladivostok-Server-Faceit-V2](https://github.com/zloybik/Only-Vladivostok-Server-Faceit-V2/releases)** の Releases から最新版をダウンロードします（`.exe` 版 または `start.bat` ソース版）。
2. `PathfinderRelay.exe`（または `start.bat`）を管理者権限で起動し、Web UI（`http://127.0.0.1:9090/`）でウラジオストク / ノボシビルスクを設定します。
3. FACEIT アンチチートを1回再起動し、5〜10分ほど待ってからキューを開始してください。

---

## 🌟 旧 v1.9.6 の機能一覧 (Legacy Features)

### 1. ~~🛡️ ウラジオストク固定 & ピン最適化 (Server Override)~~ → **⚠️ V2 へ移行済み**
* FACEIT AC 側の UDP 測定移行により、ブラウザ拡張機能からは機能しません。**[V2](https://github.com/zloybik/Only-Vladivostok-Server-Faceit-V2)** をご使用ください。

### 2. ⏱️ キュー保護 HUD & 自動再キュー (Queue Guard)
* **60秒拡張防止タイマー**: FACEITが検索範囲を広げる前にチャイム音とHUDアラートで警告。
* **自動キャンセル (Auto-Cancel)** / **自動再キュー (Auto-Requeue)** / **アンチスナイプ遅延**。

### 3. 🗣️ チーム言語レーダー & ルームチャット自動翻訳 (Team Comms & Chat Translator)
* **ルームチャット自動翻訳 (RU ➔ 日本語/英語)**: マッチルーム内のロシア語チャットをリアルタイムで自動翻訳し、メッセージ直下にインライン表示。
* **全8マップ対応 CS2コールアウト専用辞書**: Dust2 / Mirage / Nuke / Ancient / Inferno / Anubis / Cache / Vertigo の各ポジション名やロシア語スラングを自然なCS2JPカタカナに最適化。
* **公式バッチAPI & DOM国旗解析** / **VC推奨言語アドバイザー**。

### 4. 👥 パーティ同期 & 🗺️ Discord リモート VETO
* **1クリック設定コード（PF1-...）**、**Discord インタラクティブ BAN ボタン**、**双方向チャットリレー**、**自動マッチ通知**。

---

## 📜 ライセンス (License)

This project is licensed under the MIT License - see the LICENSE file for details.

*Disclaimer: This project is an independent community enhancement tool for CS2 players in Japan and the Far East, and is not officially affiliated with or endorsed by FACEIT.*
