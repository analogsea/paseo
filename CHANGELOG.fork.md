# Changelog

## [0.50.0](https://github.com/analogsea/paseo/compare/paseo-v0.49.2...paseo-v0.50.0) (2027-01-02)


### Features

* **app:** add opt-in visible foreground recovery ([dc02723](https://github.com/analogsea/paseo/commit/dc027230aaa65e5b2c66390686733c27bce8d451))
* **app:** opt in to Android visible foreground recovery ([#850](https://github.com/analogsea/paseo/issues/850)) ([b151431](https://github.com/analogsea/paseo/commit/b15143140528cb29ad7a6c9c34795275e09ece11))
* **daemon:** fence writes during protected connection takeover ([53664b4](https://github.com/analogsea/paseo/commit/53664b4309dcfef14dbf97aae8f197266492bf5f))
* **timeline:** add opt-in bounded timeline reads ([b026334](https://github.com/analogsea/paseo/commit/b0263348c32db3df12d2c6a5c1db276bc2948cd3))


### Bug Fixes

* **app:** correlate permission response attempts ([7400ab9](https://github.com/analogsea/paseo/commit/7400ab9bb8f4ef65984cdb8ee46d6d86933bd2e5))
* **app:** focus desktop composer during tab switches ([#838](https://github.com/analogsea/paseo/issues/838)) ([28ebb4d](https://github.com/analogsea/paseo/commit/28ebb4d17c2692e774e3a2bae40dd4b1e09ccea4))
* **app:** initialize the caret for restored desktop drafts ([#848](https://github.com/analogsea/paseo/issues/848)) ([9718e62](https://github.com/analogsea/paseo/commit/9718e628ae7eee93230d9cc51e67ad87692328c1))
* **app:** keep Stop tied to the intended turn ([efce254](https://github.com/analogsea/paseo/commit/efce25472a10bfd598ad8876aae4dac2fd6331f5))
* **app:** preserve send identity when retrying a draft ([2e3faa0](https://github.com/analogsea/paseo/commit/2e3faa09f68051921620362db62a9a0e8c4f149e))
* **app:** switch wide tabs on the first keyboard-visible tap ([#841](https://github.com/analogsea/paseo/issues/841)) ([7c249f6](https://github.com/analogsea/paseo/commit/7c249f65d7b4ae46841e090d57ff3aa9bef6f5f6))
* **client:** count reconnect failures once ([f9034da](https://github.com/analogsea/paseo/commit/f9034da558a4f4e0dbcae69c8dcf88189cba61e3))
* **desktop:** start Nix Linux renderer offline ([#837](https://github.com/analogsea/paseo/issues/837)) ([7240a1c](https://github.com/analogsea/paseo/commit/7240a1cca939f3a8123f16c8f037dfadfb27f4cd))
* **timeline:** fence subscription readiness at acknowledgement ([e6f7940](https://github.com/analogsea/paseo/commit/e6f79401fb251a4cc88ffc6e2fb6be3da97f9270))

## [0.49.2](https://github.com/analogsea/paseo/compare/paseo-v0.49.1...paseo-v0.49.2) (2027-01-01)


### Bug Fixes

* **agent:** allow rewinding stored chats ([2dcba06](https://github.com/analogsea/paseo/commit/2dcba0608358fb37f39c5f7056557eb1eaf0371b))
* **android:** isolate agent-adb child stdin ([#816](https://github.com/analogsea/paseo/issues/816)) ([44cad1f](https://github.com/analogsea/paseo/commit/44cad1ffa7afc8986bd44372259d0b357e6e0899))
* **android:** restore Expo recreation tests on Linux ARM64 ([#826](https://github.com/analogsea/paseo/issues/826)) ([693e0e8](https://github.com/analogsea/paseo/commit/693e0e82bafa346f8a48e5aaf6f72000988b5b32))
* **build:** isolate automatic Git hook setup ([2ebcbec](https://github.com/analogsea/paseo/commit/2ebcbec30131dfc8f980f5d9d46dc3828705476e))
* **build:** use the pinned npm in the Mise task ([2a4c67b](https://github.com/analogsea/paseo/commit/2a4c67b6146b390625ea5aa33e69b2e2b0cef5c1))
* **ci:** allow scoped format checks with only ignored files ([#818](https://github.com/analogsea/paseo/issues/818)) ([ecd0193](https://github.com/analogsea/paseo/commit/ecd0193f7bd7378a37acb7b9cfe3d96ddad16332))
* clean up the QA web daemon when setup fails ([908c9d6](https://github.com/analogsea/paseo/commit/908c9d66a17929097ba1c8f9243b1e956c0758aa))
* **cli:** share schedule reads with heartbeats ([e3913d8](https://github.com/analogsea/paseo/commit/e3913d80a98d5a2010d0d06c4c3d4ac77b6ec869))
* **cursor:** keep draft choices compatible with the selected model and upgrade SDK to 1.7.0 ([#835](https://github.com/analogsea/paseo/issues/835)) ([fcac47b](https://github.com/analogsea/paseo/commit/fcac47bc7f400f84b87cf5f2e0cf669971c6b42a))
* **dev:** streamline contributor checks ([#819](https://github.com/analogsea/paseo/issues/819)) ([18846b7](https://github.com/analogsea/paseo/commit/18846b7c5e81837bfcafb91529e7ff3d56f7a614))
* **schedule:** parse day durations consistently ([f1a569b](https://github.com/analogsea/paseo/commit/f1a569b8933733c24c9f17c39731a2141f5c2480))
* **test:** preserve the first Cursor parity failure ([026f410](https://github.com/analogsea/paseo/commit/026f4100039acece66adf6c3ff466e5084aab37c))
* **updater:** identify macOS install blockers ([18ee2a2](https://github.com/analogsea/paseo/commit/18ee2a29f3245fe0ede66d7b9066cc4a3c99202e))
* **updater:** recover stale operation locks ([19c19ea](https://github.com/analogsea/paseo/commit/19c19ea8eca9fd31bfdc40852863e5f344c71ba6))

## [0.49.1](https://github.com/analogsea/paseo/compare/paseo-v0.49.0...paseo-v0.49.1) (2026-12-27)


### Bug Fixes

* **app:** match KaTeX styles to the Markdown renderer for boxed equations ([#813](https://github.com/analogsea/paseo/issues/813)) ([3de8556](https://github.com/analogsea/paseo/commit/3de8556edf395e1098f4d60ea40c01825fa0f3df))

## [0.49.0](https://github.com/analogsea/paseo/compare/paseo-v0.48.4...paseo-v0.49.0) (2026-12-25)


### Features

* **cli:** edit relay keep-awake and tool groups on a remote host ([#798](https://github.com/analogsea/paseo/issues/798)) ([58f5576](https://github.com/analogsea/paseo/commit/58f5576e6b9a7bdbfb2bba8cb1dd25d0202dcd42))
* **cli:** revise and clear chats, capture elements, browse the plugin gallery ([#797](https://github.com/analogsea/paseo/issues/797)) ([bdb6b08](https://github.com/analogsea/paseo/commit/bdb6b086f2e4aec1af13a089dc9d9a2455725aa4))
* **cli:** update hosts and providers, manage Tailscale and Cursor, and test push ([#794](https://github.com/analogsea/paseo/issues/794)) ([a1306b3](https://github.com/analogsea/paseo/commit/a1306b349bbfa679a54bc5b528292807e04bba52))
* **heartbeats:** let any caller list and create heartbeats for any agent ([#792](https://github.com/analogsea/paseo/issues/792)) ([b9b6e8d](https://github.com/analogsea/paseo/commit/b9b6e8d59cafc0d1088fffba4b3cadda54d4bab0))


### Bug Fixes

* **agents:** stop blocking agent callers from remote workspaces, skills and heartbeats ([#788](https://github.com/analogsea/paseo/issues/788)) ([b7eb014](https://github.com/analogsea/paseo/commit/b7eb01466098731599711db6e5b39db1515456ca))
* **agents:** tell the caller when a failed dispatch holds its message ([#796](https://github.com/analogsea/paseo/issues/796)) ([411ab09](https://github.com/analogsea/paseo/commit/411ab093f41faca7d58417f511ab7f9d72117f1e))
* **android:** keep picked images when the app is recreated behind the picker ([#795](https://github.com/analogsea/paseo/issues/795)) ([bd11db3](https://github.com/analogsea/paseo/commit/bd11db31f022044c23ae659e0049aeaa435a6cf9))
* **app:** copy the remote path for remote workspaces ([#791](https://github.com/analogsea/paseo/issues/791)) ([0ec1628](https://github.com/analogsea/paseo/commit/0ec162838407094b8c32624708cb580ce4b8d1b3))
* **app:** move remote workspace details into the header and menu ([#789](https://github.com/analogsea/paseo/issues/789)) ([e71416b](https://github.com/analogsea/paseo/commit/e71416bba1e3289df95fb6624dca9416e620eb7e))
* **app:** restore adding images on iOS and Android ([#793](https://github.com/analogsea/paseo/issues/793)) ([4e67f1a](https://github.com/analogsea/paseo/commit/4e67f1af47ca94ddc2d5d91bece553b22734f539))
* **app:** show the thinking label when the folded composer has room ([#809](https://github.com/analogsea/paseo/issues/809)) ([0848107](https://github.com/analogsea/paseo/commit/0848107fbeb2b402eb87569c84452cd78e6eea6c))
* **app:** store a running turn less often in the replica cache ([#808](https://github.com/analogsea/paseo/issues/808)) ([45ec3f6](https://github.com/analogsea/paseo/commit/45ec3f668e621a68e5577391e84082b61855e737))
* **server:** notice a repository when git init finishes late ([#806](https://github.com/analogsea/paseo/issues/806)) ([3174b9d](https://github.com/analogsea/paseo/commit/3174b9df25d862b245176a6685d284fc22ce2258))
* **server:** read Git again when nobody watches the directory ([#807](https://github.com/analogsea/paseo/issues/807)) ([e36c298](https://github.com/analogsea/paseo/commit/e36c2980e1bb0bf436ce8bb0b6aafb836ab6a494))

## [0.48.4](https://github.com/analogsea/paseo/compare/paseo-v0.48.3...paseo-v0.48.4) (2026-12-25)


### Bug Fixes

* **app:** stop the crash when two sidebar lists change at once ([#787](https://github.com/analogsea/paseo/issues/787)) ([5f59b35](https://github.com/analogsea/paseo/commit/5f59b3519310700fadef621b6cd65d61c468f037))
* **desktop:** reopen the app with a clean environment after an update ([#785](https://github.com/analogsea/paseo/issues/785)) ([3f50d4a](https://github.com/analogsea/paseo/commit/3f50d4aa8dde26c1b2efdedb8a2d66474f90e0b3))

## [0.48.3](https://github.com/analogsea/paseo/compare/paseo-v0.48.2...paseo-v0.48.3) (2026-12-24)


### Bug Fixes

* **providers:** choose picker models with checkboxes that start checked, replacing the "Allow models by default" toggle that could empty the model picker ([9735b18](https://github.com/analogsea/paseo/commit/9735b182a95bf396e83f858cfe4b16af76fc4d7d))
* **workspace:** archive worktrees whose commits landed in a squash merge ([#782](https://github.com/analogsea/paseo/issues/782)) ([8a45ba9](https://github.com/analogsea/paseo/commit/8a45ba9e6a86b97c7e5ab36211bd075c21a8680c))

## [0.48.2](https://github.com/analogsea/paseo/compare/paseo-v0.48.1...paseo-v0.48.2) (2026-12-23)


### Bug Fixes

* **cursor:** show saved summaries on automatic compaction markers ([#780](https://github.com/analogsea/paseo/issues/780)) ([20b024c](https://github.com/analogsea/paseo/commit/20b024c8063bc4f80ac8edaa7a6a3fde58cfbb98))

## [0.48.1](https://github.com/analogsea/paseo/compare/paseo-v0.48.0...paseo-v0.48.1) (2026-12-23)


### Bug Fixes

* **providers:** surface newly advertised Claude models and page Codex catalogs ([#776](https://github.com/analogsea/paseo/issues/776)) ([6848ea6](https://github.com/analogsea/paseo/commit/6848ea6e4748c25ea8ea8149d0a613978395f363))

## [0.48.0](https://github.com/analogsea/paseo/compare/paseo-v0.47.3...paseo-v0.48.0) (2026-12-23)


### Features

* **chat:** show provider summaries on compaction markers ([#773](https://github.com/analogsea/paseo/issues/773)) ([f4c1564](https://github.com/analogsea/paseo/commit/f4c1564ba2be06a177be4691e1a5e47769e07d5d))
* **cursor:** retain evidence and recent exchanges across manual compaction ([#774](https://github.com/analogsea/paseo/issues/774)) ([792c3cc](https://github.com/analogsea/paseo/commit/792c3cc9333737aeb6eeb585b51199d21416247f))


### Bug Fixes

* **app:** wait for the native end pin before scrolling a reopened chat ([#775](https://github.com/analogsea/paseo/issues/775)) ([0a5ccf1](https://github.com/analogsea/paseo/commit/0a5ccf1ef8212ff7963f5676f5d8e91a507d0011))
* **cursor:** keep agent identity and history discoverable after compaction ([#771](https://github.com/analogsea/paseo/issues/771)) ([04d3303](https://github.com/analogsea/paseo/commit/04d3303e76dfc8b6958dd66c0153e2e909b10210))

## [0.47.3](https://github.com/analogsea/paseo/compare/paseo-v0.47.2...paseo-v0.47.3) (2026-12-23)


### Bug Fixes

* **app:** keep pending steers in the composer until accepted ([#770](https://github.com/analogsea/paseo/issues/770)) ([51fd643](https://github.com/analogsea/paseo/commit/51fd643320041ca6e4ddd5197f94324bd9dc9eed))
* **server:** reconcile late Cursor steers without replaying queued messages ([#768](https://github.com/analogsea/paseo/issues/768)) ([75c1ad8](https://github.com/analogsea/paseo/commit/75c1ad87548bd3606bd86b0a09fdd423fa109560))

## [0.47.2](https://github.com/analogsea/paseo/compare/paseo-v0.47.1...paseo-v0.47.2) (2026-12-22)


### Bug Fixes

* **cursor:** accept dual header and question keys in answers ([#763](https://github.com/analogsea/paseo/issues/763)) ([f471edb](https://github.com/analogsea/paseo/commit/f471edbaf9a7bb88ffe158080f2c07db96d24cef))

## [0.47.1](https://github.com/analogsea/paseo/compare/paseo-v0.47.0...paseo-v0.47.1) (2026-12-18)


### Bug Fixes

* **cursor:** restore manual compaction and SQLite rewind on SDK 1.6.1 ([#760](https://github.com/analogsea/paseo/issues/760)) ([8ed1926](https://github.com/analogsea/paseo/commit/8ed1926bb240607ef1f6f426da3ffee1afc0268f))

## [0.47.0](https://github.com/analogsea/paseo/compare/paseo-v0.46.2...paseo-v0.47.0) (2026-12-18)


### Features

* **cli:** answer exact workspace questions without approving tools ([#759](https://github.com/analogsea/paseo/issues/759)) ([c722003](https://github.com/analogsea/paseo/commit/c72200326ea7e6a0490726a885b7dc1bd2e6d704))


### Bug Fixes

* **app:** keep image pan bounds on the native UI thread ([#757](https://github.com/analogsea/paseo/issues/757)) ([87711e0](https://github.com/analogsea/paseo/commit/87711e00cf238f6f40fa0a9f913471c77d183580))

## [0.46.2](https://github.com/analogsea/paseo/compare/paseo-v0.46.1...paseo-v0.46.2) (2026-12-18)


### Bug Fixes

* **app:** keep new sidebar projects in alphabetical position ([#753](https://github.com/analogsea/paseo/issues/753)) ([b9c6cf3](https://github.com/analogsea/paseo/commit/b9c6cf3f103bc2dd8d8026a1470b0cd98b97189b))
* **app:** keep project sorting automatic until a drag ([#756](https://github.com/analogsea/paseo/issues/756)) ([e3b3534](https://github.com/analogsea/paseo/commit/e3b353464077808eb96ddb487eed756c55832ba8))
* preserve remote chat attachment history ([#755](https://github.com/analogsea/paseo/issues/755)) ([32e276a](https://github.com/analogsea/paseo/commit/32e276a8245ef6b11221a424cd50809f19ab77c7))

## [0.46.1](https://github.com/analogsea/paseo/compare/paseo-v0.46.0...paseo-v0.46.1) (2026-12-17)


### Bug Fixes

* **server:** acknowledge stop for closed conversations ([#751](https://github.com/analogsea/paseo/issues/751)) ([c75fd66](https://github.com/analogsea/paseo/commit/c75fd66b6ff3ef665b8fadec34963ba6934e4847))

## [0.46.0](https://github.com/analogsea/paseo/compare/paseo-v0.45.1...paseo-v0.46.0) (2026-12-17)


### Features

* bind Codex workspaces to native remote executors ([#739](https://github.com/analogsea/paseo/issues/739)) ([bd745b7](https://github.com/analogsea/paseo/commit/bd745b7eccfee42bd4b77d7f70932bf5a0ce4b19))
* **cli:** add browser device, feedback, and routing controls ([#749](https://github.com/analogsea/paseo/issues/749)) ([175605c](https://github.com/analogsea/paseo/commit/175605cad18bb22cdc1aaf01294341d40c7a9b0e))
* **cli:** add chat queue, background work, and provider controls ([#735](https://github.com/analogsea/paseo/issues/735)) ([3dc9086](https://github.com/analogsea/paseo/commit/3dc9086e724f8280c0f8b3036f711c0580920a43))
* **cli:** add file, forge, and review parity ([#747](https://github.com/analogsea/paseo/issues/747)) ([5441e54](https://github.com/analogsea/paseo/commit/5441e54dfd21ded4c9097c0c1ad07c07c192c0fe))
* **cli:** add workspace and agent archive controls ([#746](https://github.com/analogsea/paseo/issues/746)) ([8a190a6](https://github.com/analogsea/paseo/commit/8a190a627bbf6582585f4dcc7659ab5a2493aea9))
* **cli:** attach terminals, manage script tunnels, and trigger heartbeats ([#748](https://github.com/analogsea/paseo/issues/748)) ([c076958](https://github.com/analogsea/paseo/commit/c076958a72d42eddfdd7c9e32303d2e614247d00))
* **cli:** cover project and worktree actions ([#745](https://github.com/analogsea/paseo/issues/745)) ([9e1c4fd](https://github.com/analogsea/paseo/commit/9e1c4fd59ad001f8dbc18cbe09a4d479f51bfcb9))
* **cli:** follow structured chat events and recover timeline gaps ([#736](https://github.com/analogsea/paseo/issues/736)) ([feb04a0](https://github.com/analogsea/paseo/commit/feb04a0de837e90df56c78a118ebed3e803f3d6a))
* open protected provider images from chat ([#741](https://github.com/analogsea/paseo/issues/741)) ([2b209c3](https://github.com/analogsea/paseo/commit/2b209c330fc2595576736768d4a05036a3f6d8d2))


### Bug Fixes

* **app:** keep running tool labels singular on web ([#743](https://github.com/analogsea/paseo/issues/743)) ([b3beba4](https://github.com/analogsea/paseo/commit/b3beba48be41909e05eb6f7fa6c71e922be255a2))
* **cli:** restore text log follow tail notice ([#740](https://github.com/analogsea/paseo/issues/740)) ([8bcaf72](https://github.com/analogsea/paseo/commit/8bcaf725309f0ab1b6557f3593d1ef3d5145a03d))
* **codex:** deliver chat attachments to remote executors ([#744](https://github.com/analogsea/paseo/issues/744)) ([cdede28](https://github.com/analogsea/paseo/commit/cdede2864b46f63ef00da61803aa58c37f416739))
* read stored chat history without starting a provider ([#742](https://github.com/analogsea/paseo/issues/742)) ([7b939d8](https://github.com/analogsea/paseo/commit/7b939d88b4a0420ad173107906683d14056e18c9))

## [0.45.1](https://github.com/analogsea/paseo/compare/paseo-v0.45.0...paseo-v0.45.1) (2026-12-15)


### Bug Fixes

* **android:** load the last workspace after preference recovery ([#733](https://github.com/analogsea/paseo/issues/733)) ([b1cbe58](https://github.com/analogsea/paseo/commit/b1cbe58357c83e38693e1c31a6b7ac5187180efa))
* **release:** carry bounded recovery through desktop verification ([#732](https://github.com/analogsea/paseo/issues/732)) ([4352b02](https://github.com/analogsea/paseo/commit/4352b02af1461ff8115c181a65ad5ae1311bad06))
* **release:** harden macOS bundles signed with the personal certificate ([#727](https://github.com/analogsea/paseo/issues/727)) ([ca65301](https://github.com/analogsea/paseo/commit/ca65301ea9119d2852d1ecddc76b6ea35fbae722))

## [0.45.0](https://github.com/analogsea/paseo/compare/paseo-v0.44.1...paseo-v0.45.0) (2026-12-14)


### Bug Fixes

* **rebase:** share the signing pin and refresh the ledger for f65f2670b ([#724](https://github.com/analogsea/paseo/issues/724)) ([97fe745](https://github.com/analogsea/paseo/commit/97fe745bbeebcab49903c3994b967d555143a961))
* **release:** update the workflows manifest and lock entry together ([#726](https://github.com/analogsea/paseo/issues/726)) ([cffac7a](https://github.com/analogsea/paseo/commit/cffac7aabbb2e21232aeb161e0e2083246f5181f))

## [0.44.1](https://github.com/analogsea/paseo/compare/paseo-v0.44.0...paseo-v0.44.1) (2026-12-13)


### Bug Fixes

* **codex:** default to Daybreak Blue when available ([#719](https://github.com/analogsea/paseo/issues/719)) ([83ec8fb](https://github.com/analogsea/paseo/commit/83ec8fb8faa55d205b2f08d2fadc4c0e816a5445))

## [0.44.0](https://github.com/analogsea/paseo/compare/paseo-v0.43.4...paseo-v0.44.0) (2026-12-12)


### Features

* **codex:** select Daybreak access per model and account ([#717](https://github.com/analogsea/paseo/issues/717)) ([0551f07](https://github.com/analogsea/paseo/commit/0551f079fbadd08a5fb388b1a5a0f0c2def789f1))

## [0.43.4](https://github.com/analogsea/paseo/compare/paseo-v0.43.3...paseo-v0.43.4) (2026-12-12)


### Bug Fixes

* prefer Codex native dollar usage ([#715](https://github.com/analogsea/paseo/issues/715)) ([8aceccf](https://github.com/analogsea/paseo/commit/8aceccfb5e6b4cdfe23a13ffdaa1fb5b5de3b964))

## [0.43.3](https://github.com/analogsea/paseo/compare/paseo-v0.43.2...paseo-v0.43.3) (2026-12-12)


### Bug Fixes

* name new CLI workspaces from the first chat ([#713](https://github.com/analogsea/paseo/issues/713)) ([61267b6](https://github.com/analogsea/paseo/commit/61267b6cc8eb7e696976f5902f935213dd93f4b7))

## [0.43.2](https://github.com/analogsea/paseo/compare/paseo-v0.43.1...paseo-v0.43.2) (2026-12-10)


### Bug Fixes

* avoid redundant provider catalog requests ([#711](https://github.com/analogsea/paseo/issues/711)) ([10ba837](https://github.com/analogsea/paseo/commit/10ba8375901e5048b12edc153fbbe7e20bed89ad))

## [0.43.1](https://github.com/analogsea/paseo/compare/paseo-v0.43.0...paseo-v0.43.1) (2026-12-10)


### Bug Fixes

* accept the existing macOS release signing identity ([#709](https://github.com/analogsea/paseo/issues/709)) ([e4b07b1](https://github.com/analogsea/paseo/commit/e4b07b16de829e885003d92e470f064701d03753))

## [0.43.0](https://github.com/analogsea/paseo/compare/paseo-v0.42.4...paseo-v0.43.0) (2026-12-10)


### Features

* **macos:** sign the desktop app in release CI ([#706](https://github.com/analogsea/paseo/issues/706)) ([49da93a](https://github.com/analogsea/paseo/commit/49da93a8f41ffc82072b16f9df170026ff4b8a86))


### Bug Fixes

* **updater:** use the canonical GitHub release repository ([#704](https://github.com/analogsea/paseo/issues/704)) ([96cd6b3](https://github.com/analogsea/paseo/commit/96cd6b31cb61a43bfa624b0dd6968cf8cfd67922))

## [0.42.4](https://github.com/analogsea/paseo/compare/paseo-v0.42.3...paseo-v0.42.4) (2026-12-09)


### Bug Fixes

* **app:** clear question previews when cached chats catch up ([#692](https://github.com/analogsea/paseo/issues/692)) ([e71f9bc](https://github.com/analogsea/paseo/commit/e71f9bcd023fe688a2e0320003529f0d2ab073e5))
* **server:** exclude home sessions before project discovery ([#698](https://github.com/analogsea/paseo/issues/698)) ([73fd4f3](https://github.com/analogsea/paseo/commit/73fd4f38bbd2c84c5d24f6b19ff20ae42a21f3da))
* **server:** preserve worktree manager decisions on restore ([#700](https://github.com/analogsea/paseo/issues/700)) ([180995e](https://github.com/analogsea/paseo/commit/180995e911f75f2dc79151474dab8797de39a68e))
* **test:** align daemon integration fixtures with fork contracts ([#699](https://github.com/analogsea/paseo/issues/699)) ([29385a2](https://github.com/analogsea/paseo/commit/29385a2325097bd1fb0487e46e35c32ab9a3172b))
* **test:** check worktree Git batching with actual argv ([#695](https://github.com/analogsea/paseo/issues/695)) ([1a880ac](https://github.com/analogsea/paseo/commit/1a880ac0fd514dec5200f53c787d9a7753e0128b))
* **test:** exercise browser interactions after layout readiness ([#691](https://github.com/analogsea/paseo/issues/691)) ([50c6d7b](https://github.com/analogsea/paseo/commit/50c6d7bedbde3c4a97ebc829863e1d17b58e4994))
* **test:** isolate CLI tools and daemon identities ([#693](https://github.com/analogsea/paseo/issues/693)) ([3d36bad](https://github.com/analogsea/paseo/commit/3d36bad95e8eb4c0e2f47808e62e429446bdeb76))
* **test:** isolate macOS tests from host filesystem and shell details ([#689](https://github.com/analogsea/paseo/issues/689)) ([f5158b2](https://github.com/analogsea/paseo/commit/f5158b2c047cc72ba7ca43fd6a0f413cb1b84903))
* **test:** run workspace tests with their registered runners ([#687](https://github.com/analogsea/paseo/issues/687)) ([608024c](https://github.com/analogsea/paseo/commit/608024ce0c6cb7859b36173bbea487abf35252fa))
* **test:** synchronize filesystem observation fixtures ([#696](https://github.com/analogsea/paseo/issues/696)) ([6117ffc](https://github.com/analogsea/paseo/commit/6117ffc7b51a23d622a02c946bbc2ad3b1cd3b8e))
* **test:** use a signed OpenCode v1 fixture on Apple Silicon ([#701](https://github.com/analogsea/paseo/issues/701)) ([812088d](https://github.com/analogsea/paseo/commit/812088dc0142db960a5e010bcf9ee0d92a39a6b1))
* **test:** use portable loopback listener fixtures ([#690](https://github.com/analogsea/paseo/issues/690)) ([2e5edd3](https://github.com/analogsea/paseo/commit/2e5edd3f985cf951868e30937763f1923c380c3c))
* **test:** wait for provider response and timeline events ([#697](https://github.com/analogsea/paseo/issues/697)) ([fa172b0](https://github.com/analogsea/paseo/commit/fa172b080a0bffae27f118079214833bb129bc56))

## [0.42.3](https://github.com/analogsea/paseo/compare/paseo-v0.42.2...paseo-v0.42.3) (2026-12-09)


### Bug Fixes

* **updater:** wait for macOS app helpers before relaunch ([#684](https://github.com/analogsea/paseo/issues/684)) ([24780ba](https://github.com/analogsea/paseo/commit/24780ba8453d2ab7cbb4ef78986e66c9d8caa10f))
* **workspace:** preflight worktree launch models and ignore patch staging ([#686](https://github.com/analogsea/paseo/issues/686)) ([ad5aa45](https://github.com/analogsea/paseo/commit/ad5aa45b5daae1e04d14befa9fc3fdfadd3449af))

## [0.42.2](https://github.com/analogsea/paseo/compare/paseo-v0.42.1...paseo-v0.42.2) (2026-12-09)


### Bug Fixes

* **cli:** preflight Claude and Cursor SDK models ([#682](https://github.com/analogsea/paseo/issues/682)) ([8f587f6](https://github.com/analogsea/paseo/commit/8f587f6bdb1ca3e364ffbaea1dc64b0e3283632b))

## [0.42.1](https://github.com/analogsea/paseo/compare/paseo-v0.42.0...paseo-v0.42.1) (2026-12-09)


### Bug Fixes

* **agents:** use provider-native structured output ([#680](https://github.com/analogsea/paseo/issues/680)) ([48032a0](https://github.com/analogsea/paseo/commit/48032a07ea2618193868ab75046c1e8fe288edbf))
* **cli:** validate explicit models before provisioning ([#677](https://github.com/analogsea/paseo/issues/677)) ([18cf267](https://github.com/analogsea/paseo/commit/18cf267e17f3eca83cb40d97d15092d25c9a019b))
* **server:** explain child finishes without a final message ([#679](https://github.com/analogsea/paseo/issues/679)) ([55a01de](https://github.com/analogsea/paseo/commit/55a01dec5012a5fbab2dccf1ff9e5ea164e63f27))
* **voice:** keep provider sessions stable across toggles ([#681](https://github.com/analogsea/paseo/issues/681)) ([d26b6f8](https://github.com/analogsea/paseo/commit/d26b6f84f4ba80849b11485711c6a63ca2c98bfe))

## [0.42.0](https://github.com/analogsea/paseo/compare/paseo-v0.41.0...paseo-v0.42.0) (2026-12-09)


### Features

* **cli:** detach agent runs across workspaces by default ([#674](https://github.com/analogsea/paseo/issues/674)) ([ca98b66](https://github.com/analogsea/paseo/commit/ca98b66fbd66e84cf278c4af282d959a25ff0a0f))


### Bug Fixes

* **cli:** archive empty workspaces after failed launches ([#676](https://github.com/analogsea/paseo/issues/676)) ([4d15257](https://github.com/analogsea/paseo/commit/4d152575c527a4c6eae7b3da9ccc360086a03996))

## [0.41.0](https://github.com/analogsea/paseo/compare/paseo-v0.40.0...paseo-v0.41.0) (2026-12-09)


### Features

* **cli:** return early when Paseo will notify the caller ([#667](https://github.com/analogsea/paseo/issues/667)) ([141908b](https://github.com/analogsea/paseo/commit/141908b03d0582308e4bb26f3a8de15698017a7b))
* **cli:** verify agent launch settings and workspace placement ([#672](https://github.com/analogsea/paseo/issues/672)) ([4fac35f](https://github.com/analogsea/paseo/commit/4fac35fc890f9956a552b7d91ccf6814812f186b))
* **workspace:** protect worktree changes during CLI archive ([#671](https://github.com/analogsea/paseo/issues/671)) ([f408a7e](https://github.com/analogsea/paseo/commit/f408a7e5e5759930065d0fbc225bbe28611975f1))


### Bug Fixes

* **agents:** use available tools in finish notifications ([#670](https://github.com/analogsea/paseo/issues/670)) ([a8d117c](https://github.com/analogsea/paseo/commit/a8d117cc91729fc83e5961623103b20279757cd2))
* **cli:** normalize question answers and add inspect aliases ([#668](https://github.com/analogsea/paseo/issues/668)) ([e6f7783](https://github.com/analogsea/paseo/commit/e6f77833f3c69c9d2ab793c77494e910e866d0e6))

## [0.40.0](https://github.com/analogsea/paseo/compare/paseo-v0.39.2...paseo-v0.40.0) (2026-12-08)


### Features

* **providers:** enforce host model availability and use Paseo chats for Cursor delegation ([#665](https://github.com/analogsea/paseo/issues/665)) ([26b9c8d](https://github.com/analogsea/paseo/commit/26b9c8dc9b6dc502e946d5c613a645acac67df46))

## [0.39.2](https://github.com/analogsea/paseo/compare/paseo-v0.39.1...paseo-v0.39.2) (2026-12-08)


### Bug Fixes

* **cursor-sdk:** update the bundled SDK to 1.5.5 ([#662](https://github.com/analogsea/paseo/issues/662)) ([9a07332](https://github.com/analogsea/paseo/commit/9a07332c153a2447e739e065d532492306c290eb))
* **release:** restore Android grammars and reuse signed macOS zstd ([#657](https://github.com/analogsea/paseo/issues/657)) ([4ffbd58](https://github.com/analogsea/paseo/commit/4ffbd5805d296313747e4ce940796f7c7251e429))

## [0.39.1](https://github.com/iExalt/paseo/compare/paseo-v0.39.0...paseo-v0.39.1) (2026-11-28)


### Bug Fixes

* **app:** restore Android sidebar swipe gestures ([#656](https://github.com/iExalt/paseo/issues/656)) ([a1a6509](https://github.com/iExalt/paseo/commit/a1a6509e345b4e40079a0a00a275a27b82f0a913))

## [0.39.0](https://github.com/iExalt/paseo/compare/paseo-v0.38.4...paseo-v0.39.0) (2026-11-28)


### Features

* **app:** migrate the mobile runtime to Expo SDK 58 ([#646](https://github.com/iExalt/paseo/issues/646)) ([ea48523](https://github.com/iExalt/paseo/commit/ea48523af7b9adb7216a5a67a93bc7f4b0bb83f8))
* **app:** upgrade the Mermaid diagram runtime ([#647](https://github.com/iExalt/paseo/issues/647)) ([85da1b1](https://github.com/iExalt/paseo/commit/85da1b1c02579825b46603369bdf1ec774a8df50))
* **providers:** migrate ACP connections and OpenCode background fixture ([#640](https://github.com/iExalt/paseo/issues/640)) ([023a2f3](https://github.com/iExalt/paseo/commit/023a2f361d3f3635b466d025bc9eae9c88c1d1dc))


### Bug Fixes

* **app:** reconcile workspace archive undo with the host directory ([24cb2c5](https://github.com/iExalt/paseo/commit/24cb2c5afccc628251ff37f3ac8960630abfcfee))
* **app:** use the browser entry for xterm ligatures ([#642](https://github.com/iExalt/paseo/issues/642)) ([902871f](https://github.com/iExalt/paseo/commit/902871f81449590bac2bd5fc9bc4afc02283b876))
* **markdown:** preserve typed specs for native Metro codegen ([#645](https://github.com/iExalt/paseo/issues/645)) ([98ac366](https://github.com/iExalt/paseo/commit/98ac366bea41a6aba55f6bb9f90d50d1dfa0fd19))
* **rebase:** allow the pinned Markdown workspace migration ([#631](https://github.com/iExalt/paseo/issues/631)) ([740ffe0](https://github.com/iExalt/paseo/commit/740ffe00d436ce4d20ad50583791a6f3b8e25f73))

## [0.38.4](https://github.com/iExalt/paseo/compare/paseo-v0.38.3...paseo-v0.38.4) (2026-11-27)


### Bug Fixes

* **cursor-sdk:** suppress automatic commit attribution ([ae89318](https://github.com/iExalt/paseo/commit/ae89318779bd46ad43faf49a08fa0b89f857a0c1))
* **cursor-sdk:** upgrade to 1.5.2 ([d728b7b](https://github.com/iExalt/paseo/commit/d728b7b7c916d10257de530bd4ae579f3e66303b))
* **diff:** preserve index timestamps in worktree comparisons ([#620](https://github.com/iExalt/paseo/issues/620)) ([d27133f](https://github.com/iExalt/paseo/commit/d27133f4bc34a630828548e8367b93f11d6c5e6c))

## [0.38.3](https://github.com/iExalt/paseo/compare/paseo-v0.38.2...paseo-v0.38.3) (2026-11-26)


### Bug Fixes

* **cursor-sdk:** suppress replayed final reports after reconnect ([#617](https://github.com/iExalt/paseo/issues/617)) ([8a455cc](https://github.com/iExalt/paseo/commit/8a455cc6cdc33d7a365957f0e4f93ceb6e325dd7))

## [0.38.2](https://github.com/iExalt/paseo/compare/paseo-v0.38.1...paseo-v0.38.2) (2026-11-26)


### Bug Fixes

* **daemon:** log what blocks idle shutdown ([#615](https://github.com/iExalt/paseo/issues/615)) ([c955e98](https://github.com/iExalt/paseo/commit/c955e98a022fde0906354867d0676fbd754b14da))

## [0.38.1](https://github.com/iExalt/paseo/compare/paseo-v0.38.0...paseo-v0.38.1) (2026-11-26)


### Bug Fixes

* **cursor-sdk:** select Cursor skills with /name text ([#613](https://github.com/iExalt/paseo/issues/613)) ([9970eec](https://github.com/iExalt/paseo/commit/9970eecc37e29e1e0c3fbb958d417284b22dfa71))

## [0.38.0](https://github.com/iExalt/paseo/compare/paseo-v0.37.5...paseo-v0.38.0) (2026-11-25)


### Features

* **server:** log Cursor SDK reconnects with their trigger ([#611](https://github.com/iExalt/paseo/issues/611)) ([c42c550](https://github.com/iExalt/paseo/commit/c42c5508e4da42e5b13c7cfe1bb7a0f492e9f94d))

## [0.37.5](https://github.com/iExalt/paseo/compare/paseo-v0.37.4...paseo-v0.37.5) (2026-11-25)


### Bug Fixes

* **notifications:** show question text instead of input JSON ([#609](https://github.com/iExalt/paseo/issues/609)) ([15f6955](https://github.com/iExalt/paseo/commit/15f69554e52eaa0965f2d527142638bccf169583))

## [0.37.4](https://github.com/iExalt/paseo/compare/paseo-v0.37.3...paseo-v0.37.4) (2026-11-24)


### Bug Fixes

* **app:** open a markdown link once when its label is a URL ([#607](https://github.com/iExalt/paseo/issues/607)) ([b71a324](https://github.com/iExalt/paseo/commit/b71a324cb3351350ab414ff21b95b2e7eb127131))

## [0.37.3](https://github.com/iExalt/paseo/compare/paseo-v0.37.2...paseo-v0.37.3) (2026-11-24)


### Bug Fixes

* **cursor-sdk:** send instructions once per context window ([#603](https://github.com/iExalt/paseo/issues/603)) ([cbdc542](https://github.com/iExalt/paseo/commit/cbdc54215537ed3a2e2f756b1d16fbdf28b768b6))


### Performance Improvements

* **ci:** cache Playwright Chromium and Metro transforms in deep verification ([#606](https://github.com/iExalt/paseo/issues/606)) ([1694083](https://github.com/iExalt/paseo/commit/169408329253aed93dee78666eb447d1fd068690))
* **ci:** trim redundant routine checks and rebalance routine lanes ([#604](https://github.com/iExalt/paseo/issues/604)) ([d830ef7](https://github.com/iExalt/paseo/commit/d830ef78f57208f56d577414e459e5c295268c7f))

## [0.37.2](https://github.com/iExalt/paseo/compare/paseo-v0.37.1...paseo-v0.37.2) (2026-11-24)


### Bug Fixes

* **cursor-sdk:** recover chats whose daemon crashed after their shells exited ([#602](https://github.com/iExalt/paseo/issues/602)) ([4e58b7b](https://github.com/iExalt/paseo/commit/4e58b7bad182bbc7af705fbe7717a81b7b1d1c60))
* **cursor-sdk:** store chats in the SDK SQLite store ([#600](https://github.com/iExalt/paseo/issues/600)) ([8a07bf6](https://github.com/iExalt/paseo/commit/8a07bf6e839932bba05c19c49f7060f35a9f0fb1))

## [0.37.1](https://github.com/iExalt/paseo/compare/paseo-v0.37.0...paseo-v0.37.1) (2026-11-24)


### Bug Fixes

* **cursor-sdk:** show only the compaction card for /compact ([#594](https://github.com/iExalt/paseo/issues/594)) ([701773e](https://github.com/iExalt/paseo/commit/701773eded9c904f95cb91a72b086c8f0993215e))


### Performance Improvements

* **ci:** parallelize routine integration and CLI spawn tests ([#597](https://github.com/iExalt/paseo/issues/597)) ([29b8c63](https://github.com/iExalt/paseo/commit/29b8c6337989f6d74216f01c4b65065d4d23b222))
* **ci:** speed up deep verification cache restore, lifecycle e2e, and desktop timeout ([#598](https://github.com/iExalt/paseo/issues/598)) ([920b11d](https://github.com/iExalt/paseo/commit/920b11d94c55c2bcabd61a280eb86a7baa846e4a))
* **server:** cut Cursor SDK loopback parity runtime by skipping unused daemon startup work ([#596](https://github.com/iExalt/paseo/issues/596)) ([4ab9258](https://github.com/iExalt/paseo/commit/4ab9258e03440167a23465bf974af7489bd57373))

## [0.37.0](https://github.com/iExalt/paseo/compare/paseo-v0.36.0...paseo-v0.37.0) (2026-11-23)


### Features

* **cursor-sdk:** report per-step context window usage and model limits ([#590](https://github.com/iExalt/paseo/issues/590)) ([8d47ad3](https://github.com/iExalt/paseo/commit/8d47ad3c8bb31fe3e180253e1f83cd110d6507ae))
* **cursor-sdk:** track chat and subagent cost via Cursor dashboard usage events ([#593](https://github.com/iExalt/paseo/issues/593)) ([ebc7373](https://github.com/iExalt/paseo/commit/ebc737333c8304d1e5152f30f825d4a030ff3b31))
* **cursor:** show computer use and screen recording as cards ([#589](https://github.com/iExalt/paseo/issues/589)) ([80e8313](https://github.com/iExalt/paseo/commit/80e83138933835a80da265ad3fd1f98c6d18075b))
* **cursor:** show generated and MCP images inline ([#587](https://github.com/iExalt/paseo/issues/587)) ([a9ca313](https://github.com/iExalt/paseo/commit/a9ca3136389b4142c24d4e071d6df2a4bfba0733))
* **cursor:** show modifier keys and key strokes in computer use actions ([#592](https://github.com/iExalt/paseo/issues/592)) ([be7d1d5](https://github.com/iExalt/paseo/commit/be7d1d5f6ce7afecbbe2358fb5d76bda282433cd))
* **cursor:** show typed cards for the remaining Cursor SDK tools ([#586](https://github.com/iExalt/paseo/issues/586)) ([469cc28](https://github.com/iExalt/paseo/commit/469cc2830195b0602dad84de67ea0512fe0f3f73))


### Bug Fixes

* **app:** stop appending raw Cursor SDK payloads to tool details ([#582](https://github.com/iExalt/paseo/issues/582)) ([41a1711](https://github.com/iExalt/paseo/commit/41a1711c9f8a8bc8dfae4ef38249ebf37460bd62))
* **cursor:** harden Cursor SDK history replay and recovery ([#591](https://github.com/iExalt/paseo/issues/591)) ([2c2935e](https://github.com/iExalt/paseo/commit/2c2935eecfbd09de93439dd405375120b4aa62de))
* **cursor:** show failed, sub-agent and MCP tool calls without raw JSON ([#585](https://github.com/iExalt/paseo/issues/585)) ([97c52bb](https://github.com/iExalt/paseo/commit/97c52bb53accaeb9566bba3e974a00e0d2c8c613))
* **cursor:** show shell commands with a nonzero exit as failed ([#588](https://github.com/iExalt/paseo/issues/588)) ([6ab15c4](https://github.com/iExalt/paseo/commit/6ab15c4606d803f301d5b8017175140705f061ce))
* **server:** accept JPEG, GIF and WebP in question-image prompt ([#584](https://github.com/iExalt/paseo/issues/584)) ([e997a1f](https://github.com/iExalt/paseo/commit/e997a1faf73d4bcd004711aed857d24141c6d027))

## [0.36.0](https://github.com/iExalt/paseo/compare/paseo-v0.35.0...paseo-v0.36.0) (2026-11-23)


### Features

* **cursor:** rewind local Cursor SDK chats to an earlier prompt ([#579](https://github.com/iExalt/paseo/issues/579)) ([8ef4765](https://github.com/iExalt/paseo/commit/8ef476519c6de32beafeaab7f036ce23b77134e1))


### Bug Fixes

* **cursor:** keep a cancelled run's usage when a stale cancellation writes last ([#581](https://github.com/iExalt/paseo/issues/581)) ([f9b604b](https://github.com/iExalt/paseo/commit/f9b604bc60950d27b1964dee8a4a43344ece182a))

## [0.35.0](https://github.com/iExalt/paseo/compare/paseo-v0.34.0...paseo-v0.35.0) (2026-11-23)


### Features

* **skills:** release and update Paseo, and verify idle daemon upgrades ([#575](https://github.com/iExalt/paseo/issues/575)) ([8e51383](https://github.com/iExalt/paseo/commit/8e5138376051ece4bcca3a9cfe8a1f659c7bdbbf))


### Bug Fixes

* **cursor:** match Antigravity’s question tool ([#577](https://github.com/iExalt/paseo/issues/577)) ([a291c28](https://github.com/iExalt/paseo/commit/a291c285e1b948eb5c67ae999e5d320faaa30930))
* **cursor:** show MCP tool names and search queries ([#578](https://github.com/iExalt/paseo/issues/578)) ([9fda464](https://github.com/iExalt/paseo/commit/9fda464862cd749de19bc37e104401d586f23aaa))

## [0.34.0](https://github.com/iExalt/paseo/compare/paseo-v0.33.0...paseo-v0.34.0) (2026-11-23)


### Features

* **cursor-sdk:** discover Codex-aligned skill directories ([#571](https://github.com/iExalt/paseo/issues/571)) ([97df4a5](https://github.com/iExalt/paseo/commit/97df4a5bdcb1462df41fda88bf5948b1ad6f2159))
* **cursor-sdk:** discover namespaced Codex plugin skills ([#573](https://github.com/iExalt/paseo/issues/573)) ([2319bb2](https://github.com/iExalt/paseo/commit/2319bb2cd05038a2889264ea31d0b3f1c090b4b7))
* **cursor-sdk:** load Codex-aligned AGENTS instructions ([#570](https://github.com/iExalt/paseo/issues/570)) ([bbdef78](https://github.com/iExalt/paseo/commit/bbdef78efc52475b2e651bd7ca3ad89ce70b29e8))

## [0.33.0](https://github.com/iExalt/paseo/compare/paseo-v0.32.1...paseo-v0.33.0) (2026-11-23)


### Features

* **cursor-sdk:** discover and explicitly invoke scoped skills ([#562](https://github.com/iExalt/paseo/issues/562)) ([d433756](https://github.com/iExalt/paseo/commit/d433756b123ef3313f2e3d78adc32b5659515469))
* **cursor-sdk:** mediate questions and load trusted workspace instructions ([#566](https://github.com/iExalt/paseo/issues/566)) ([60a871a](https://github.com/iExalt/paseo/commit/60a871a1eba681bdbb9ec77d7a7cad19f3f4b468))
* **cursor-sdk:** report tool activity and usage and support voice ([#568](https://github.com/iExalt/paseo/issues/568)) ([b86b101](https://github.com/iExalt/paseo/commit/b86b101d74b8e98b7897d3c35db55ad8b044e60d))
* **cursor-sdk:** support session maintenance and local import ([#567](https://github.com/iExalt/paseo/issues/567)) ([5c85fee](https://github.com/iExalt/paseo/commit/5c85feee0c6e9a30e1b847b6f331d49b1b0e7391))


### Bug Fixes

* **cursor-sdk:** apply caller identity and launch settings to shells ([#564](https://github.com/iExalt/paseo/issues/564)) ([d755d1d](https://github.com/iExalt/paseo/commit/d755d1dade64ad5cc354cb4e2133bded9c3c3f5d))
* **cursor-sdk:** keep effective model settings consistent ([#563](https://github.com/iExalt/paseo/issues/563)) ([194c228](https://github.com/iExalt/paseo/commit/194c228d5ef9f5a0c08e959810244b08e47b3720))
* **cursor-sdk:** recover host sign-in and refresh turn credentials ([#561](https://github.com/iExalt/paseo/issues/561)) ([ffb40bc](https://github.com/iExalt/paseo/commit/ffb40bc9014c35014a2d8b3cb1db8ae4a7866810))
* **cursor-sdk:** recover interrupted runs in the same chat ([#565](https://github.com/iExalt/paseo/issues/565)) ([d25195a](https://github.com/iExalt/paseo/commit/d25195a8708c50d1a030058f84ee104406dd3fe0))
* **server:** preserve Cursor SDK history and run ownership ([#558](https://github.com/iExalt/paseo/issues/558)) ([f73f183](https://github.com/iExalt/paseo/commit/f73f183348aed8b4dd95aa0980fe554efc6266b3))
* **usage:** preserve provider readings and report unpriced runs ([#569](https://github.com/iExalt/paseo/issues/569)) ([10d90c2](https://github.com/iExalt/paseo/commit/10d90c2f39ff9f51b1f3c9e8ccb7355e12f7c335))

## [0.32.1](https://github.com/iExalt/paseo/compare/paseo-v0.32.0...paseo-v0.32.1) (2026-11-22)


### Bug Fixes

* **server:** clear inherited caller identity at daemon startup ([#555](https://github.com/iExalt/paseo/issues/555)) ([5cfc726](https://github.com/iExalt/paseo/commit/5cfc7261d6c9951959a0b50e5b26d5ea13e219e8))

## [0.32.0](https://github.com/iExalt/paseo/compare/paseo-v0.31.0...paseo-v0.32.0) (2026-11-22)


### Features

* **android:** let PASEO_HERMES_COMMAND replace the npm hermesc ([#551](https://github.com/iExalt/paseo/issues/551)) ([afb7dd4](https://github.com/iExalt/paseo/commit/afb7dd4de65298886f9dd350647e3954c8f7b50e))


### Bug Fixes

* **agents:** limit default send callbacks to direct children ([#554](https://github.com/iExalt/paseo/issues/554)) ([a504edf](https://github.com/iExalt/paseo/commit/a504edf9af639b6f6d1b10f05657470a44cd126b))
* **app:** preserve text typed during input focus ([#553](https://github.com/iExalt/paseo/issues/553)) ([aced952](https://github.com/iExalt/paseo/commit/aced952db35975f14aaa1b49746f592d536053ae))

## [0.31.0](https://github.com/iExalt/paseo/compare/paseo-v0.30.0...paseo-v0.31.0) (2026-11-21)


### Features

* **agent:** add Cursor SDK browser sign-in ([#550](https://github.com/iExalt/paseo/issues/550)) ([019a734](https://github.com/iExalt/paseo/commit/019a734215c457df5324c1c863a6fc057bec9dc5))
* **agent:** add native Cursor SDK provider ([#548](https://github.com/iExalt/paseo/issues/548)) ([5c11f37](https://github.com/iExalt/paseo/commit/5c11f3714aace5eadefcaec922b0d45ae691dd1e))

## [0.30.0](https://github.com/iExalt/paseo/compare/paseo-v0.29.1...paseo-v0.30.0) (2026-11-17)


### Features

* **app:** enable Android keyboard shortcut rebinding ([#538](https://github.com/iExalt/paseo/issues/538)) ([ff98fc4](https://github.com/iExalt/paseo/commit/ff98fc4a9d7751f001feb61898c4a66ee1055ede))
* **app:** hide unused models in host pickers ([#527](https://github.com/iExalt/paseo/issues/527)) ([1fe1887](https://github.com/iExalt/paseo/commit/1fe188738deba1e0cd495dcfb428fc0f3371e48b))
* **app:** reveal shortcuts beside controls on modifier hold ([#546](https://github.com/iExalt/paseo/issues/546)) ([acb4bf9](https://github.com/iExalt/paseo/commit/acb4bf9c38ad890e5ce8502f90c98cc16c09446e))
* **app:** trigger skills autocomplete with dollar mentions ([#524](https://github.com/iExalt/paseo/issues/524)) ([6ed4974](https://github.com/iExalt/paseo/commit/6ed4974f5f79e0a0f1fcd727f7a68f40a9e5ee30))


### Bug Fixes

* **app:** expose autocomplete rows as buttons ([#530](https://github.com/iExalt/paseo/issues/530)) ([989b646](https://github.com/iExalt/paseo/commit/989b646b1b9c5329201257c7d0aa90c4213ce0bd))
* **app:** improve shortcut badge contrast and hide refresh chrome ([#540](https://github.com/iExalt/paseo/issues/540)) ([6e7c49f](https://github.com/iExalt/paseo/commit/6e7c49f9b74733335eacd421f9debf1445589cde))
* **app:** keep direct host actions above Android navigation ([#537](https://github.com/iExalt/paseo/issues/537)) ([8b2cbb1](https://github.com/iExalt/paseo/commit/8b2cbb1a3d186eba982276369952f942fa084acc))
* **app:** keep the notification preview on screen while the chat list places its rows ([#541](https://github.com/iExalt/paseo/issues/541)) ([3389a0a](https://github.com/iExalt/paseo/commit/3389a0a84cf00a49db9badc4e7eb2e3ab475e9b4))
* **app:** keep the rewound message when the timeline refresh is superseded ([#514](https://github.com/iExalt/paseo/issues/514)) ([d6bd219](https://github.com/iExalt/paseo/commit/d6bd2196a9b8a784ba145fd002228dc3b3195d17))
* **app:** load the bundled terminal font on Android ([#512](https://github.com/iExalt/paseo/issues/512)) ([a9e22f8](https://github.com/iExalt/paseo/commit/a9e22f8dd9c7f046e9e67e852acfed0acd14db5e))
* **app:** recover notification taps after Android Back ([#543](https://github.com/iExalt/paseo/issues/543)) ([3306f55](https://github.com/iExalt/paseo/commit/3306f558d721a6ab83f54b97ba33ffa3f29d5262))
* **app:** reveal existing shortcut hints on modifier hold ([#536](https://github.com/iExalt/paseo/issues/536)) ([fcb581a](https://github.com/iExalt/paseo/commit/fcb581a82e08e3623aae7fc7563284707781dba3))
* **client:** replace a silent socket after one short check when a user is waiting ([#539](https://github.com/iExalt/paseo/issues/539)) ([da085b7](https://github.com/iExalt/paseo/commit/da085b7ed79982791376abe45d0537974491bbc9))
* **codex:** route full-access commands through auto-review ([#518](https://github.com/iExalt/paseo/issues/518)) ([d64aec1](https://github.com/iExalt/paseo/commit/d64aec1def0a22f5c9726ac1c0c909829497d95a))
* **rebase:** refuse stale inputs and incorporated targets ([#528](https://github.com/iExalt/paseo/issues/528)) ([4b0e43d](https://github.com/iExalt/paseo/commit/4b0e43d51b5f399e19e9431269b2295a60d9a1bd))
* **schedules:** honor archive on finish in agent tool ([#522](https://github.com/iExalt/paseo/issues/522)) ([d718908](https://github.com/iExalt/paseo/commit/d718908e9c5caedf53219151240787f71712fa4e))


### Performance Improvements

* **app:** skip the rewind's own timeline refresh on owned-subscription daemons ([#516](https://github.com/iExalt/paseo/issues/516)) ([819b621](https://github.com/iExalt/paseo/commit/819b621f625c6bce5f52c4c08c05d8bb446ef07c))

## [0.29.1](https://github.com/iExalt/paseo/compare/paseo-v0.29.0...paseo-v0.29.1) (2026-11-16)


### Bug Fixes

* **desktop:** sign the installed macOS app with a stable identity ([#511](https://github.com/iExalt/paseo/issues/511)) ([f772e00](https://github.com/iExalt/paseo/commit/f772e0002b00fcc658be98944aa123a45e40ae6e))
* **server:** ignore skill rewrites that leave the catalog unchanged ([#509](https://github.com/iExalt/paseo/issues/509)) ([3412bed](https://github.com/iExalt/paseo/commit/3412bed90f9c361de039e3c0ed1d61c9050bf102))

## [0.29.0](https://github.com/iExalt/paseo/compare/paseo-v0.28.0...paseo-v0.29.0) (2026-11-16)


### Features

* **rebase:** add staged skill and publication verification ([#502](https://github.com/iExalt/paseo/issues/502)) ([f47ea8f](https://github.com/iExalt/paseo/commit/f47ea8ff19c8b274044231c86a9480f2db2fd28a))
* **rebase:** add validate-only dispatch mode ([#494](https://github.com/iExalt/paseo/issues/494)) ([fcad105](https://github.com/iExalt/paseo/commit/fcad105bcf58a2e67e548f7d1953cf6c6888d68b))


### Bug Fixes

* **app:** refocus the terminal input when it returns with the keyboard up ([#505](https://github.com/iExalt/paseo/issues/505)) ([20adec0](https://github.com/iExalt/paseo/commit/20adec047cc19b3025709aa100a83237cbac94f3))
* **ci:** sign Nix hash refresh commits through GitHub ([#487](https://github.com/iExalt/paseo/issues/487)) ([6abe404](https://github.com/iExalt/paseo/commit/6abe4041ced9576467ba03d0bf1474aa19831263))
* **desktop:** read settings regression results from the returned object in browser-tabs e2e ([#501](https://github.com/iExalt/paseo/issues/501)) ([c9b1468](https://github.com/iExalt/paseo/commit/c9b1468dfa15e7494a9a15376ab8d96ffa6b286e))
* **rebase:** admit reviewed partials and pin upstream sync ([#488](https://github.com/iExalt/paseo/issues/488)) ([3d276a4](https://github.com/iExalt/paseo/commit/3d276a4e67984ad9f9d9b467855c1421bfdae5be))
* **rebase:** carry curated supersession decisions across rewrites ([#484](https://github.com/iExalt/paseo/issues/484)) ([cfa3982](https://github.com/iExalt/paseo/commit/cfa3982edc1b0bcf690f8feaab4fe8902faa2f4c))
* **rebase:** carry the ledger onto published history ([#498](https://github.com/iExalt/paseo/issues/498)) ([2b79a8a](https://github.com/iExalt/paseo/commit/2b79a8a5c14d4f75a76ff1a687ad858b60df7d68))
* **rebase:** name dirty paths when validation refuses the tree ([#497](https://github.com/iExalt/paseo/issues/497)) ([0c887ac](https://github.com/iExalt/paseo/commit/0c887ac3ff545b8512262a3464845f9e9a02c388))
* **rebase:** refresh the scrubbed release trigger identity ([#489](https://github.com/iExalt/paseo/issues/489)) ([5c867e2](https://github.com/iExalt/paseo/commit/5c867e2c60249063a3e25bba6cfdb97359f747e3))
* **server:** avoid skill watcher canary reloads through symlinks ([#499](https://github.com/iExalt/paseo/issues/499)) ([0f80f9c](https://github.com/iExalt/paseo/commit/0f80f9cfe0cd5f40ac7347e48f3bd064b442652d))
* **server:** watch a skill directory recreated at the same path ([#507](https://github.com/iExalt/paseo/issues/507)) ([4c424d8](https://github.com/iExalt/paseo/commit/4c424d879be084dc9a826720e772318d17dad374))

## [0.28.0](https://github.com/iExalt/paseo/compare/paseo-v0.27.0...paseo-v0.28.0) (2026-11-14)


### Features

* **cli:** add agent rewind and conversation forks ([#458](https://github.com/iExalt/paseo/issues/458)) ([04bf394](https://github.com/iExalt/paseo/commit/04bf3947ce39cf2c036a2eac38c5d3d205580715))
* **cli:** add schedule fields and heartbeat lifecycle commands ([#471](https://github.com/iExalt/paseo/issues/471)) ([c75dbee](https://github.com/iExalt/paseo/commit/c75dbeec6870628c337c42b9a89f8ac740fab07b))
* **cli:** add terminal metadata and launch parity ([#463](https://github.com/iExalt/paseo/issues/463)) ([3d3c875](https://github.com/iExalt/paseo/commit/3d3c8757983159a960f5b5406228d35e516b9a0a))
* **cli:** attach structured context to agent prompts ([#464](https://github.com/iExalt/paseo/issues/464)) ([ede6546](https://github.com/iExalt/paseo/commit/ede6546f50eb18a8c7a77ae8a4a7476418bf860e))
* **cli:** configure and create remote projects ([#473](https://github.com/iExalt/paseo/issues/473)) ([990a67a](https://github.com/iExalt/paseo/commit/990a67a618fc6d8a09030e6fb3d6cccb98855780))
* **cli:** create and apply saved agent profiles ([#474](https://github.com/iExalt/paseo/issues/474)) ([99127a8](https://github.com/iExalt/paseo/commit/99127a862571ce42880413fc13ae5f69afcd0190))
* **cli:** edit remote config and provider settings ([#466](https://github.com/iExalt/paseo/issues/466)) ([aa03010](https://github.com/iExalt/paseo/commit/aa0301078738a301930bd8cf4883985667e5b2de))
* **cli:** expose agent context and nullable usage ([#450](https://github.com/iExalt/paseo/issues/450)) ([007de3d](https://github.com/iExalt/paseo/commit/007de3d07160bed14c24816a52a0f0d90bc42372))
* **cli:** expose checkout git and forge operations ([#461](https://github.com/iExalt/paseo/issues/461)) ([142adea](https://github.com/iExalt/paseo/commit/142adeae70c8540357169e1e3db173584ba6155c))
* **cli:** expose daemon information and provider refresh ([#457](https://github.com/iExalt/paseo/issues/457)) ([a00d18b](https://github.com/iExalt/paseo/commit/a00d18bb566ac7c6d3f5faef4c878693d72a2dd0))
* **cli:** expose host skills, models and session discovery ([#462](https://github.com/iExalt/paseo/issues/462)) ([33d4efa](https://github.com/iExalt/paseo/commit/33d4efa511970bb6009e171e98b07cb0fe77ed06))
* **cli:** expose structured agent timelines and prompt positions ([#453](https://github.com/iExalt/paseo/issues/453)) ([296d172](https://github.com/iExalt/paseo/commit/296d17282284a6222eea7bc3b450dddfd8fc24af))
* **cli:** expose workspace descriptors and setup status ([#451](https://github.com/iExalt/paseo/issues/451)) ([ab04f9a](https://github.com/iExalt/paseo/commit/ab04f9aa6c7b5185c6b87c1030bf91eb53ecd74c))
* **cli:** list and acknowledge agent attention ([#454](https://github.com/iExalt/paseo/issues/454)) ([fe2b1dd](https://github.com/iExalt/paseo/commit/fe2b1dd5f07193a24d6eccae1665ae01571f5b42))
* **cli:** list provider slash commands and skills ([#467](https://github.com/iExalt/paseo/issues/467)) ([5fa0eca](https://github.com/iExalt/paseo/commit/5fa0ecaf201e8f5c4adc2e305aee743cf5d0b072))
* **cli:** list provider subagents and read their timelines ([#460](https://github.com/iExalt/paseo/issues/460)) ([6c08e40](https://github.com/iExalt/paseo/commit/6c08e40227ca33d832b0828c619546e896d55baf))
* **cli:** manage remote host files ([#469](https://github.com/iExalt/paseo/issues/469)) ([738b186](https://github.com/iExalt/paseo/commit/738b186121f6cc0187edf7acb76d0f169e0e4ac9))
* **cli:** manage workspace labels and recovery ([#455](https://github.com/iExalt/paseo/issues/455)) ([d0b5ae5](https://github.com/iExalt/paseo/commit/d0b5ae5c290bab52cfad7091b0c59e027e463d4f))
* **cli:** search workspace refs and clone repositories ([#456](https://github.com/iExalt/paseo/issues/456)) ([45f5ac5](https://github.com/iExalt/paseo/commit/45f5ac5251d814ab78576fda38099bc692527675))
* **cli:** show host API spend summaries ([#459](https://github.com/iExalt/paseo/issues/459)) ([436f78a](https://github.com/iExalt/paseo/commit/436f78aa52713b65df475fb203141f0abf6efa3f))


### Bug Fixes

* **agents:** remove unpublished worktrees on automatic archive ([#472](https://github.com/iExalt/paseo/issues/472)) ([75b6d94](https://github.com/iExalt/paseo/commit/75b6d946aa83bb31fe7fccf6578fb917e7bbedf3))
* **android:** capture binary screenshots with bounded receipts ([#477](https://github.com/iExalt/paseo/issues/477)) ([2ec8c1b](https://github.com/iExalt/paseo/commit/2ec8c1bbffb8205a64f373ec467ef1154d655818))
* **cli:** preserve automation output and exit contracts ([#449](https://github.com/iExalt/paseo/issues/449)) ([c2b83e4](https://github.com/iExalt/paseo/commit/c2b83e4656b848f49a3bacfc90867900026c206e))
* **cli:** preserve complete permission batch outcomes ([#476](https://github.com/iExalt/paseo/issues/476)) ([38ef9c6](https://github.com/iExalt/paseo/commit/38ef9c6647ab2f3fedddc6c25e53cd849aba1426))
* **cli:** remove pure confirmation flags ([#468](https://github.com/iExalt/paseo/issues/468)) ([a55bc08](https://github.com/iExalt/paseo/commit/a55bc0886647fc98509d6ffdca6109576d6f412e))
* **e2e:** align Metro loopback origins ([#475](https://github.com/iExalt/paseo/issues/475)) ([86d673e](https://github.com/iExalt/paseo/commit/86d673e7fa4267bef4e062e4138d052785dfd986))
* fence stale timelines and recover workspace navigation ([#465](https://github.com/iExalt/paseo/issues/465)) ([abefe5e](https://github.com/iExalt/paseo/commit/abefe5e7e8e25d2e1143a516658be4e5f3f238ac))

## [0.27.0](https://github.com/iExalt/paseo/compare/paseo-v0.26.2...paseo-v0.27.0) (2026-11-13)


### Features

* **server:** resolve the login shell env in the packaged supervisor ([#446](https://github.com/iExalt/paseo/issues/446)) ([0fc5d1a](https://github.com/iExalt/paseo/commit/0fc5d1a981cced4969f34b14cfe7078ab266119b))


### Bug Fixes

* **server:** find installed app independently of worker launch ([#445](https://github.com/iExalt/paseo/issues/445)) ([0695e80](https://github.com/iExalt/paseo/commit/0695e8059836b6a92e3ba4ec94385e6d2c590334))

## [0.26.2](https://github.com/iExalt/paseo/compare/paseo-v0.26.1...paseo-v0.26.2) (2026-11-13)


### Bug Fixes

* **desktop:** close remaining idle daemon upgrade stalls ([#444](https://github.com/iExalt/paseo/issues/444)) ([15b18ef](https://github.com/iExalt/paseo/commit/15b18ef491ac03ef1284ea0ba9e8ee0c156539b4))
* **server:** allow idle shutdown after history-only Codex resume ([#442](https://github.com/iExalt/paseo/issues/442)) ([dfa6b10](https://github.com/iExalt/paseo/commit/dfa6b1077edf0da424ea456d94d48907c9bfa511))

## [0.26.1](https://github.com/iExalt/paseo/compare/paseo-v0.26.0...paseo-v0.26.1) (2026-11-11)


### Bug Fixes

* **android:** dismiss background alerts after remote interaction ([#439](https://github.com/iExalt/paseo/issues/439)) ([5edc63e](https://github.com/iExalt/paseo/commit/5edc63ed06f6288d710554fbaed9278de99085b5))
* **app:** count folded agent messages in the turn summary line ([#432](https://github.com/iExalt/paseo/issues/432)) ([bd0e87c](https://github.com/iExalt/paseo/commit/bd0e87cc2f27e3f0e4f890eced0ad3e47670c5dd))
* **app:** let users select and copy permission prompt text ([#437](https://github.com/iExalt/paseo/issues/437)) ([a143205](https://github.com/iExalt/paseo/commit/a1432055c41bafb799f27cdde161b128b06fa612))
* **app:** open every stream disclosure below its header ([#440](https://github.com/iExalt/paseo/issues/440)) ([b350abc](https://github.com/iExalt/paseo/commit/b350abca40d674f8bf1e7a71ba6bed560c67be4c))
* **app:** scope Android push dismissal to its owning host ([#434](https://github.com/iExalt/paseo/issues/434)) ([85a3875](https://github.com/iExalt/paseo/commit/85a3875b47fcf73834cc6c738b9bed2b38441ccf))
* **app:** stop the web Markdown preview crash and finish the mono font follow-ups ([#438](https://github.com/iExalt/paseo/issues/438)) ([c9e4884](https://github.com/iExalt/paseo/commit/c9e4884f9ddf7f1b0860bd0e03877a3771634058))
* **app:** use the bundled mono font everywhere so box-drawing lines up ([#436](https://github.com/iExalt/paseo/issues/436)) ([34f25f3](https://github.com/iExalt/paseo/commit/34f25f37b7ae7653e6374f899b4a3e5d61713944))
* **cli:** validate question answers before submission ([#441](https://github.com/iExalt/paseo/issues/441)) ([d55a22d](https://github.com/iExalt/paseo/commit/d55a22d423996886f6896e4d480cdd26e3dc7801))
* **server:** tell Claude the permission prompt's warning when the user denies it ([#435](https://github.com/iExalt/paseo/issues/435)) ([8eb436a](https://github.com/iExalt/paseo/commit/8eb436a72165abc11a44235c102eb76b8a2dafcf))

## [0.26.0](https://github.com/iExalt/paseo/compare/paseo-v0.25.1...paseo-v0.26.0) (2026-11-10)


### Features

* **server:** archive workspaces with their last agent ([#430](https://github.com/iExalt/paseo/issues/430)) ([54a8905](https://github.com/iExalt/paseo/commit/54a8905a129c5f53586368d96850516bb0dae060))


### Bug Fixes

* **android:** preserve root layout after rotation ([#429](https://github.com/iExalt/paseo/issues/429)) ([5311a29](https://github.com/iExalt/paseo/commit/5311a29f2715a08580734f1c94448f70f8ae0b71))
* **app:** preserve workspace links during host discovery ([#422](https://github.com/iExalt/paseo/issues/422)) ([1c98d70](https://github.com/iExalt/paseo/commit/1c98d70f9043a200bb2484cc97e153dde577edfc))
* expose readable diff and image descriptions ([#424](https://github.com/iExalt/paseo/issues/424)) ([2b6a506](https://github.com/iExalt/paseo/commit/2b6a506fc2ebb236429877b069a51a943e20d2d6))
* **hooks:** check staged mjs files with format and lint ([#420](https://github.com/iExalt/paseo/issues/420)) ([9f55783](https://github.com/iExalt/paseo/commit/9f55783afcea83c3367f9dc2e4818ecf0d0b3ae8))
* keep file readers above Android navigation ([#427](https://github.com/iExalt/paseo/issues/427)) ([6a3b166](https://github.com/iExalt/paseo/commit/6a3b166a0bb0cb1818dba8ce03411a2f67316c08))
* keep image viewer open across layout changes ([#428](https://github.com/iExalt/paseo/issues/428)) ([68be6f0](https://github.com/iExalt/paseo/commit/68be6f081b41089d580a9a0786a32ef651d63ce3))
* **server:** notify callers when detached CLI workers finish ([#431](https://github.com/iExalt/paseo/issues/431)) ([cffca66](https://github.com/iExalt/paseo/commit/cffca66ee1e450200d72229e305d707ecb76a875))
* **updates:** add bounded release fallbacks on desktop platforms ([#417](https://github.com/iExalt/paseo/issues/417)) ([09f9bfa](https://github.com/iExalt/paseo/commit/09f9bfae1a3f6274bc5d10e99ad5fdcf00581b59))

## [0.25.1](https://github.com/iExalt/paseo/compare/paseo-v0.25.0...paseo-v0.25.1) (2026-11-10)


### Bug Fixes

* **app:** check latest Android release before bounded fallbacks ([#415](https://github.com/iExalt/paseo/issues/415)) ([966184c](https://github.com/iExalt/paseo/commit/966184c48d79b68e7ea0a4bf4135dcecf1d3bf3d))

## [0.25.0](https://github.com/iExalt/paseo/compare/paseo-v0.24.8...paseo-v0.25.0) (2026-11-09)


### Features

* **cli:** check run modes before creating a workspace and teach worker placement in prime ([#413](https://github.com/iExalt/paseo/issues/413)) ([3e2fddf](https://github.com/iExalt/paseo/commit/3e2fddf925b881fa44c8b0d36d90fc9db312e508))
* **cli:** warn when a new workspace lands in a duplicate project for the same checkout ([#412](https://github.com/iExalt/paseo/issues/412)) ([2d9f1dd](https://github.com/iExalt/paseo/commit/2d9f1dd869181adbd448318bf4ac251dad4ebcd9))

## [0.24.8](https://github.com/iExalt/paseo/compare/paseo-v0.24.7...paseo-v0.24.8) (2026-11-09)


### Bug Fixes

* **app:** guard unsupported fork iOS builds explicitly ([#411](https://github.com/iExalt/paseo/issues/411)) ([0c81af8](https://github.com/iExalt/paseo/commit/0c81af8df2cfdd3e0aeed2ab378956b7aa807673))
* **desktop:** load NSIS updater from its CommonJS export ([#407](https://github.com/iExalt/paseo/issues/407)) ([bbcd511](https://github.com/iExalt/paseo/commit/bbcd511ada8bf9d71be652971ea3f84973a842ed))
* **desktop:** recover Windows update downloads and installer launches ([#409](https://github.com/iExalt/paseo/issues/409)) ([68c2659](https://github.com/iExalt/paseo/commit/68c2659d9aa56bd365fc90b24b699855ed745d21))
* **linux:** preserve update recovery and active CLI routing ([#410](https://github.com/iExalt/paseo/issues/410)) ([6beec7d](https://github.com/iExalt/paseo/commit/6beec7ddd66a4097d59f1bae9296a2e6a69a8d42))

## [0.24.7](https://github.com/iExalt/paseo/compare/paseo-v0.24.6...paseo-v0.24.7) (2026-11-08)


### Bug Fixes

* **daemon:** use installed Nix release for settings restart ([#405](https://github.com/iExalt/paseo/issues/405)) ([ae213eb](https://github.com/iExalt/paseo/commit/ae213eb3aa0a6e84f5c0acc228b418bf52cc49a5))

## [0.24.6](https://github.com/iExalt/paseo/compare/paseo-v0.24.5...paseo-v0.24.6) (2026-11-08)


### Bug Fixes

* **server:** show Claude's reason on bypass-mode permission prompts ([#403](https://github.com/iExalt/paseo/issues/403)) ([6cea773](https://github.com/iExalt/paseo/commit/6cea773f37e741ccd890877adb6fc8a86be3a3dc))

## [0.24.5](https://github.com/iExalt/paseo/compare/paseo-v0.24.4...paseo-v0.24.5) (2026-11-08)


### Bug Fixes

* **daemon:** allow idle upgrades with unlaunched Claude sessions ([#401](https://github.com/iExalt/paseo/issues/401)) ([7b56719](https://github.com/iExalt/paseo/commit/7b5671935078d0a4250a4902bc064b9f72720dd2))

## [0.24.4](https://github.com/iExalt/paseo/compare/paseo-v0.24.3...paseo-v0.24.4) (2026-11-08)


### Bug Fixes

* **app:** refresh connected chats on notification taps ([#398](https://github.com/iExalt/paseo/issues/398)) ([85b79b0](https://github.com/iExalt/paseo/commit/85b79b094c898f257ea8fa9a599a2666ad44df3c))

## [0.24.3](https://github.com/iExalt/paseo/compare/paseo-v0.24.2...paseo-v0.24.3) (2026-11-07)


### Bug Fixes

* **app:** open received messages downwards and fix their spacing ([#393](https://github.com/iExalt/paseo/issues/393)) ([38fa21e](https://github.com/iExalt/paseo/commit/38fa21e43b754f6187359bdfcc39fea87da8069b))

## [0.24.2](https://github.com/iExalt/paseo/compare/paseo-v0.24.1...paseo-v0.24.2) (2026-11-07)


### Bug Fixes

* **app:** show received agent messages as turn inputs ([#391](https://github.com/iExalt/paseo/issues/391)) ([7f37aa3](https://github.com/iExalt/paseo/commit/7f37aa3a77afefca59827a240418b8cfe47d107e))

## [0.24.1](https://github.com/iExalt/paseo/compare/paseo-v0.24.0...paseo-v0.24.1) (2026-11-07)


### Bug Fixes

* **agents:** discover Paseo commands through installed CLI help ([#383](https://github.com/iExalt/paseo/issues/383)) ([9d0f69d](https://github.com/iExalt/paseo/commit/9d0f69d0511fdcc4f7698dea781f8759326f5421))
* **agents:** trim CLI discovery guidance ([#386](https://github.com/iExalt/paseo/issues/386)) ([930b4de](https://github.com/iExalt/paseo/commit/930b4de8038dc37715d1d6a998e205f158100455))
* **app:** collapse agent messages and present CLI sends ([#389](https://github.com/iExalt/paseo/issues/389)) ([2930346](https://github.com/iExalt/paseo/commit/293034650fc93971d4e6a0fbb9cce16944685dc4))
* **app:** stop file readers at document edges ([#388](https://github.com/iExalt/paseo/issues/388)) ([a77df23](https://github.com/iExalt/paseo/commit/a77df232a69f02967ea5848dd047ae4ddcef828f))


### Performance Improvements

* **cli:** defer runtime imports during command startup ([#385](https://github.com/iExalt/paseo/issues/385)) ([0d0f96c](https://github.com/iExalt/paseo/commit/0d0f96ca65307822b98241136b4c40d2181d4465))

## [0.24.0](https://github.com/iExalt/paseo/compare/paseo-v0.23.1...paseo-v0.24.0) (2026-11-07)


### Features

* **skills:** refresh catalogs and slash menus during sessions ([#380](https://github.com/iExalt/paseo/issues/380)) ([4a3a8be](https://github.com/iExalt/paseo/commit/4a3a8be5329f29c8f5bce0eac35b7bca87dd663c))
* **updates:** add automatic fork updates on Windows and Linux ([#381](https://github.com/iExalt/paseo/issues/381)) ([2eea412](https://github.com/iExalt/paseo/commit/2eea412a3e47e3b81278d9520732c03cb7987868))


### Bug Fixes

* **app:** align received agent message footers with replies ([#377](https://github.com/iExalt/paseo/issues/377)) ([fd4f01a](https://github.com/iExalt/paseo/commit/fd4f01a4c8faa29f4993dc4859c607ec8ff26bbe))
* **app:** preserve project order across directory identity changes ([#382](https://github.com/iExalt/paseo/issues/382)) ([226b500](https://github.com/iExalt/paseo/commit/226b5000ec5b4f2457c5a6cc3911ec8d1bf32608))
* preserve session state across daemon and app restarts ([#379](https://github.com/iExalt/paseo/issues/379)) ([f849e88](https://github.com/iExalt/paseo/commit/f849e8830913e448cb187a4a23c1d71ed0211159))

## [0.23.1](https://github.com/iExalt/paseo/compare/paseo-v0.23.0...paseo-v0.23.1) (2026-11-06)


### Bug Fixes

* **updates:** separate app updates from host daemon upgrades ([#375](https://github.com/iExalt/paseo/issues/375)) ([7c65693](https://github.com/iExalt/paseo/commit/7c65693d14c69ff4bca9fbfc0666805f56d11136))

## [0.23.0](https://github.com/iExalt/paseo/compare/paseo-v0.22.0...paseo-v0.23.0) (2026-11-06)


### Features

* show skill text as Markdown for OpenCode and Codex ([#364](https://github.com/iExalt/paseo/issues/364)) ([e840615](https://github.com/iExalt/paseo/commit/e840615ee04ce4bb0db8524a09b919aa7b792ab5))


### Bug Fixes

* **app:** collapse agent-to-agent messages in chat ([#370](https://github.com/iExalt/paseo/issues/370)) ([67dd514](https://github.com/iExalt/paseo/commit/67dd514c9655440469ea551c6ad367cbd8e8f404))
* **app:** fit image previews to native size and screen ([#368](https://github.com/iExalt/paseo/issues/368)) ([6198d8a](https://github.com/iExalt/paseo/commit/6198d8a86cb7f5711e64d567e42acc6e77af0ce3))
* **app:** make image panning follow mouse, touch and trackpad ([#369](https://github.com/iExalt/paseo/issues/369)) ([2efa296](https://github.com/iExalt/paseo/commit/2efa296c438cffc58476b26a4bc008cd0b37a84f))
* **claude:** show the skill's text in the Skill tool call detail ([#362](https://github.com/iExalt/paseo/issues/362)) ([01a4b43](https://github.com/iExalt/paseo/commit/01a4b43c95f79b4408e5e867cbb3192f89686c59))
* **codex:** show the skill text the model saw, and bound skill reads ([#365](https://github.com/iExalt/paseo/issues/365)) ([65bf45f](https://github.com/iExalt/paseo/commit/65bf45f1327b2cd8320f0ee4463a4bfa44a2e152))
* **schedules:** show full details and trigger heartbeats now ([#366](https://github.com/iExalt/paseo/issues/366)) ([2c27bd2](https://github.com/iExalt/paseo/commit/2c27bd2ef741967693ad49928b153cc07f0ed3e4))


### Performance Improvements

* **app:** show notification messages on the first chat frame ([#371](https://github.com/iExalt/paseo/issues/371)) ([469753f](https://github.com/iExalt/paseo/commit/469753f5f6178765a68f2e052cdcaca96c4a84a1))

## [0.22.0](https://github.com/iExalt/paseo/compare/paseo-v0.21.1...paseo-v0.22.0) (2026-11-05)


### Features

* **cli:** add prime guidance and fix agent ergonomics ([#358](https://github.com/iExalt/paseo/issues/358)) ([dfd91ac](https://github.com/iExalt/paseo/commit/dfd91ac793706156836f224a898e7108a675a316))
* **workspaces:** update visibility and workspace settings atomically ([#360](https://github.com/iExalt/paseo/issues/360)) ([ae2c99e](https://github.com/iExalt/paseo/commit/ae2c99eb6940f6733b9fcdced9ee95df9dc9aac7))


### Bug Fixes

* **app:** sort projects when selecting project grouping ([#361](https://github.com/iExalt/paseo/issues/361)) ([48a48f2](https://github.com/iExalt/paseo/commit/48a48f224a8af9171a69424db966b753b91ffee8))

## [0.21.1](https://github.com/iExalt/paseo/compare/paseo-v0.21.0...paseo-v0.21.1) (2026-11-05)


### Bug Fixes

* **app:** keep mobile update icon spinning during installation ([#356](https://github.com/iExalt/paseo/issues/356)) ([17ffbe1](https://github.com/iExalt/paseo/commit/17ffbe10b7a8bc5113bf313028f1432f9f4bc26f))

## [0.21.0](https://github.com/iExalt/paseo/compare/paseo-v0.20.0...paseo-v0.21.0) (2026-11-04)


### Features

* keep agents running through desktop updates ([#355](https://github.com/iExalt/paseo/issues/355)) ([f5b4bfc](https://github.com/iExalt/paseo/commit/f5b4bfc1b353c0ab72a4a9f51749d5afe3f53b53))


### Bug Fixes

* **skills:** route releases to the fork flow and fix fork doc drift ([#348](https://github.com/iExalt/paseo/issues/348)) ([3b85ef1](https://github.com/iExalt/paseo/commit/3b85ef18d5e717834730c00e1da9318dad8f7d52))

## [0.20.0](https://github.com/iExalt/paseo/compare/paseo-v0.19.0...paseo-v0.20.0) (2026-11-04)


### Features

* **app:** add alphabetical workspace sorting ([#346](https://github.com/iExalt/paseo/issues/346)) ([fcdbb1d](https://github.com/iExalt/paseo/commit/fcdbb1dd7ff6d53123854a7221d41b11240871dd))

## [0.19.0](https://github.com/iExalt/paseo/compare/paseo-v0.18.0...paseo-v0.19.0) (2026-11-03)


### Features

* accept full session IDs as CLI agent targets ([#317](https://github.com/iExalt/paseo/issues/317)) ([076d89e](https://github.com/iExalt/paseo/commit/076d89ee2ff1f0c7eb2ff83dd634e0b14621dcd1))


### Bug Fixes

* **android:** enable Java native access in build-apk.mjs ([#338](https://github.com/iExalt/paseo/issues/338)) ([da696d7](https://github.com/iExalt/paseo/commit/da696d76ce94a5673a665da9824fb9f36c704af4))
* **android:** refuse a delta update when the disk is too full ([#344](https://github.com/iExalt/paseo/issues/344)) ([1eb7a27](https://github.com/iExalt/paseo/commit/1eb7a27db49252f2de3ce77b3bd8bd0456efa81e))
* **app:** deliver a queued prompt once when its reply is lost ([#331](https://github.com/iExalt/paseo/issues/331)) ([50c61e5](https://github.com/iExalt/paseo/commit/50c61e532a2bcbe6b576ce9fa22a404a041fa6c9))
* **app:** give a queued prompt a new ID after a definite send failure ([#335](https://github.com/iExalt/paseo/issues/335)) ([971017e](https://github.com/iExalt/paseo/commit/971017e482cee7f6b9f91a4cf9ad5df3b90047f3))
* **app:** keep queued prompts across reloads and cap image previews ([#342](https://github.com/iExalt/paseo/issues/342)) ([af49094](https://github.com/iExalt/paseo/commit/af49094196de83293a5a9b8019c261514394f29e))
* **cli:** refuse ambiguous permission, worktree and agent targets ([#326](https://github.com/iExalt/paseo/issues/326)) ([438be22](https://github.com/iExalt/paseo/commit/438be22bd5bcf10c79e58c8bd222fcbffc06e934))
* **cli:** reject ambiguous agent ID prefixes instead of picking the first ([#319](https://github.com/iExalt/paseo/issues/319)) ([374eac2](https://github.com/iExalt/paseo/commit/374eac20968d453967edf289664d29531847e769))
* **plugins:** reap esbuild on idle, scaffold the plugin API range, clear stale staging ([#340](https://github.com/iExalt/paseo/issues/340)) ([7693af0](https://github.com/iExalt/paseo/commit/7693af0a50712f2bd7b269065cc79f95c5c4372a))
* **server:** keep a merge in progress when Pull fails, and clean up squash conflicts ([#329](https://github.com/iExalt/paseo/issues/329)) ([3ea3200](https://github.com/iExalt/paseo/commit/3ea3200e5e4b328b8c0f5469902e4addebe8d6b0))
* **server:** keep agent attention right across unread, stop and archive ([#334](https://github.com/iExalt/paseo/issues/334)) ([dde9e45](https://github.com/iExalt/paseo/commit/dde9e457fd20f9b854550b99bd9b0b12e3cdfe74))
* **server:** keep only an 8 KiB stderr tail for ACP agents ([#339](https://github.com/iExalt/paseo/issues/339)) ([75bf1cd](https://github.com/iExalt/paseo/commit/75bf1cd6f7e4e0355568f898bfeb1c5f9ea95814))
* **server:** keep schedules running past a cron with no next run, and cap run history ([#332](https://github.com/iExalt/paseo/issues/332)) ([96e7f7a](https://github.com/iExalt/paseo/commit/96e7f7aa3edc72ffc8a80746fffad495dd5f65c8))
* **server:** kill a closed terminal's whole process tree ([#330](https://github.com/iExalt/paseo/issues/330)) ([08cb69b](https://github.com/iExalt/paseo/commit/08cb69b07e19f305a3d956bf6e38cda9303578bd))
* **server:** make archive deletion safe for custom roots and concurrent creates ([#336](https://github.com/iExalt/paseo/issues/336)) ([079aca8](https://github.com/iExalt/paseo/commit/079aca89a4192a726fe085ab73e2e1090991162d))
* **server:** refuse a stash pop when the index names another stash ([#341](https://github.com/iExalt/paseo/issues/341)) ([f4d19ce](https://github.com/iExalt/paseo/commit/f4d19ce9c4cde680a51118cb955d8597adc90450))
* **server:** stop leaking proxy sockets, FIFO opens and old uploads ([#337](https://github.com/iExalt/paseo/issues/337)) ([9fb3bfb](https://github.com/iExalt/paseo/commit/9fb3bfb1ed2a3cd4e56bcca8cca9a27feabc28a7))
* **server:** stop load errors from wiping the registry or daemon identity ([#328](https://github.com/iExalt/paseo/issues/328)) ([37b3d40](https://github.com/iExalt/paseo/commit/37b3d402a125413163791df2bd7eeadfbe1def76))
* **server:** tighten daemon WebSocket admission and password checks ([#327](https://github.com/iExalt/paseo/issues/327)) ([8198c29](https://github.com/iExalt/paseo/commit/8198c29ce08c7a81697cc83ed642341468bc5564))

## [0.18.0](https://github.com/iExalt/paseo/compare/paseo-v0.17.1...paseo-v0.18.0) (2026-11-02)


### Features

* **app:** show question images against the agent cwd, capped for dialogs ([#308](https://github.com/iExalt/paseo/issues/308)) ([4741d67](https://github.com/iExalt/paseo/commit/4741d673e4e54c2ac9b892036dd0088570cfa2ed))
* draw image-only option previews and show images as notification placeholders ([#309](https://github.com/iExalt/paseo/issues/309)) ([937f868](https://github.com/iExalt/paseo/commit/937f8684c1649b322ad751ceb0fe4e4a6847a3bc))
* **server:** tell agents question dialogs show images ([#310](https://github.com/iExalt/paseo/issues/310)) ([864bc4a](https://github.com/iExalt/paseo/commit/864bc4ad622ced754d5006a9d2b54c9d481c0f28))


### Bug Fixes

* **app:** let an Android push go once its own thread is read ([#315](https://github.com/iExalt/paseo/issues/315)) ([09c0f16](https://github.com/iExalt/paseo/commit/09c0f1622feee8b41f4b7eb16a7de42c1f033ba1))
* **app:** list image MIME types for Android keyboards that skip */* ([#314](https://github.com/iExalt/paseo/issues/314)) ([0d7d94e](https://github.com/iExalt/paseo/commit/0d7d94ec0eaed44029f3cbfa9f38b063d1dfbc7d))
* **app:** paste copied images on Android with Ctrl+V and keyboard paste ([#313](https://github.com/iExalt/paseo/issues/313)) ([f85f323](https://github.com/iExalt/paseo/commit/f85f3231dbcb7c7bb72cae688cf8eaf69cbfaf14))
* **app:** paste images on Android from keyboards and the long-press menu ([#312](https://github.com/iExalt/paseo/issues/312)) ([1aedc1a](https://github.com/iExalt/paseo/commit/1aedc1ac32d020f54ee1fd71a5e2a5929c470838))
* **app:** skip attachment garbage collection when IndexedDB is missing ([#304](https://github.com/iExalt/paseo/issues/304)) ([3f4dfa0](https://github.com/iExalt/paseo/commit/3f4dfa0b6997e8fc40d9fe9074d88cac15f76b5f))
* **relay:** run the relay e2e against the local worker ([#316](https://github.com/iExalt/paseo/issues/316)) ([f7d0538](https://github.com/iExalt/paseo/commit/f7d0538e0193cc7818a9b2982298503e8b2525ee))


### Performance Improvements

* **ci:** shorten the server unit lanes ([#305](https://github.com/iExalt/paseo/issues/305)) ([211ff68](https://github.com/iExalt/paseo/commit/211ff6892d3bda58cfffe37f90ca9a41f7540abe))
* **server:** stop server tests waiting out production timeouts ([#306](https://github.com/iExalt/paseo/issues/306)) ([923ea18](https://github.com/iExalt/paseo/commit/923ea18bc9213d56598a26ef744ba9eed7db40d7))

## [0.17.1](https://github.com/iExalt/paseo/compare/paseo-v0.17.0...paseo-v0.17.1) (2026-10-31)


### Bug Fixes

* **release:** load upstream 0.14 built-ins and leave the macos-14 brownout ([#296](https://github.com/iExalt/paseo/issues/296)) ([b8e6dac](https://github.com/iExalt/paseo/commit/b8e6dacea1079ad20205a24b8e48b568093f2182))
* **scripts:** build workspace declarations before a fresh typecheck ([#297](https://github.com/iExalt/paseo/issues/297)) ([6fc0049](https://github.com/iExalt/paseo/commit/6fc00492cfc5769456eca6cbc69b5bab25b29bfa))


### Performance Improvements

* **ci:** cut the critical server-unit lane ([#301](https://github.com/iExalt/paseo/issues/301)) ([af16400](https://github.com/iExalt/paseo/commit/af164008178465d345069b7c8c04d05ad4cd403b))

## [0.17.0](https://github.com/iExalt/paseo/compare/paseo-v0.16.0...paseo-v0.17.0) (2026-10-31)


### Features

* **android:** build the fork variant for agent testing ([#286](https://github.com/iExalt/paseo/issues/286)) ([bb6460c](https://github.com/iExalt/paseo/commit/bb6460ca5b4a891c8a8504a9ae67846c7fef3a1b))
* **app:** add a transfer agent switch that shows the preferences Transfer row ([#276](https://github.com/iExalt/paseo/issues/276)) ([3b41fbf](https://github.com/iExalt/paseo/commit/3b41fbffb8480db06fcee89d05594640dc7245e3))
* **app:** add agent debug switches for terminal trace, frozen clock and the notification prompt ([#275](https://github.com/iExalt/paseo/issues/275)) ([489adaf](https://github.com/iExalt/paseo/commit/489adafe43df7caff05dc80788453b130ed621de))
* **app:** add browser probes with qa:web, console and fake desktop fixtures ([#283](https://github.com/iExalt/paseo/issues/283)) ([ba090cd](https://github.com/iExalt/paseo/commit/ba090cd4029d3d7f7b5ab3322db86b0ad96980c6))
* **app:** chain the direct connection fields and add agent testIDs to Find, settings and the update row ([#268](https://github.com/iExalt/paseo/issues/268)) ([058c9ce](https://github.com/iExalt/paseo/commit/058c9ce85b099d6eecc269fb4703415ed9419778))
* **app:** log agent-observable state as [paseo-agent] lines and route paseo://pair links ([#267](https://github.com/iExalt/paseo/issues/267)) ([cab4305](https://github.com/iExalt/paseo/commit/cab4305dbfdc64ec0fd9921a7972a1ede2634117))
* **app:** mark the open chat's readiness for agents waiting on a turn ([#274](https://github.com/iExalt/paseo/issues/274)) ([ab8dafb](https://github.com/iExalt/paseo/commit/ab8dafbe566592de9132b014cf5ab2f2627eca00))
* **app:** update the fork Android app without the system installer screens ([#262](https://github.com/iExalt/paseo/issues/262)) ([1c0e486](https://github.com/iExalt/paseo/commit/1c0e48647693609daaf70d7f6e43bd6d2326bc6f))
* **cli:** name ignored daemon start overrides and add daemon pair --app-url ([#265](https://github.com/iExalt/paseo/issues/265)) ([7d58cef](https://github.com/iExalt/paseo/commit/7d58cefc8f51b42d013449129e4c3756b13afc93))
* **desktop:** add desktop:sandbox, a headless desktop app for agents ([#284](https://github.com/iExalt/paseo/issues/284)) ([2367505](https://github.com/iExalt/paseo/commit/23675058baceabb26131797b15ca4696fd4811dd))
* dismiss notifications once their thread is resolved ([#273](https://github.com/iExalt/paseo/issues/273)) ([1d5bf5f](https://github.com/iExalt/paseo/commit/1d5bf5f9ac7c8e9eda652d8b361978c459380a58))
* **scripts:** add agent-adb.py, an Android helper for agents ([#282](https://github.com/iExalt/paseo/issues/282)) ([ddf9a2a](https://github.com/iExalt/paseo/commit/ddf9a2af544cf1ed020710b686d73c9577a809ef))
* **scripts:** add qa:web, a one-command scratch daemon for browser checks ([#280](https://github.com/iExalt/paseo/issues/280)) ([3335517](https://github.com/iExalt/paseo/commit/33355177197f97775c201229d2224c0cecd6376a))


### Bug Fixes

* **app:** demand the host directory from the workspace route ([#7918](https://github.com/iExalt/paseo/issues/7918)) ([9abc4f4](https://github.com/iExalt/paseo/commit/9abc4f41f60b5748de414b80c79bd1845cdd05df))
* **app:** say when Android refuses a verified fork update ([#292](https://github.com/iExalt/paseo/issues/292)) ([33d0f89](https://github.com/iExalt/paseo/commit/33d0f89506c807161767d98b846cb89222f94bba))
* **app:** say when the fork updater cannot reach GitHub ([#288](https://github.com/iExalt/paseo/issues/288)) ([0f93bde](https://github.com/iExalt/paseo/commit/0f93bde20e8b4b85911a7049e570e07cd14f2660))
* **app:** scroll the inverted Android chat the right way with a mouse wheel ([#281](https://github.com/iExalt/paseo/issues/281)) ([c5839fd](https://github.com/iExalt/paseo/commit/c5839fdf40c0b7aa40a50d807f7e1645dae69b9f))
* **ci:** keep the routine dependency cache across release version bumps ([#295](https://github.com/iExalt/paseo/issues/295)) ([fb1a0b8](https://github.com/iExalt/paseo/commit/fb1a0b80f0ebd1dc343ae4517debe4988f61754f))
* **ci:** make latency advisory and log its measurement ([#294](https://github.com/iExalt/paseo/issues/294)) ([79064f9](https://github.com/iExalt/paseo/commit/79064f912fa8293eb7b0973351a8d6814df8c380))
* **desktop:** keep dev and test logs with their userData ([#290](https://github.com/iExalt/paseo/issues/290)) ([3edb11e](https://github.com/iExalt/paseo/commit/3edb11e10eff00063b618faa45c70bc6f494da58))
* **desktop:** keep direct unpackaged launches out of the installed app's userData ([#285](https://github.com/iExalt/paseo/issues/285)) ([75d66c6](https://github.com/iExalt/paseo/commit/75d66c608fa4a3fcecbc5d442959cb50cc15d40e))
* **scripts:** check node-pty's native build before qa:web starts a daemon ([#291](https://github.com/iExalt/paseo/issues/291)) ([e696b5b](https://github.com/iExalt/paseo/commit/e696b5b89ae56a9850373234cee49447b5ad5175))
* **server:** await notification rule persistence ([a4f1dfa](https://github.com/iExalt/paseo/commit/a4f1dfac73c6804163e8e95def47c36b24ee4e00))
* show full-resolution images in chat threads ([#270](https://github.com/iExalt/paseo/issues/270)) ([efb823a](https://github.com/iExalt/paseo/commit/efb823a200e5ecbdd9869df620c9795bf23bb831))

## [0.16.0](https://github.com/iExalt/paseo/compare/paseo-v0.15.0...paseo-v0.16.0) (2026-10-30)


### Features

* **app:** add a keep-awake switch to the host pair device page ([#259](https://github.com/iExalt/paseo/issues/259)) ([25d718b](https://github.com/iExalt/paseo/commit/25d718bada039f3bbaef435489bb978385b04693))
* **server:** keep the Mac awake while the relay is enabled ([#258](https://github.com/iExalt/paseo/issues/258)) ([e7e3813](https://github.com/iExalt/paseo/commit/e7e3813ee0701dfecd4ad6f6d44cd25ed9d15432))


### Bug Fixes

* **server:** give the first agent tab the generated workspace title ([#261](https://github.com/iExalt/paseo/issues/261)) ([41860b9](https://github.com/iExalt/paseo/commit/41860b9331a8cdd1af04247de680737846e9a724))

## [0.15.0](https://github.com/iExalt/paseo/compare/paseo-v0.14.0...paseo-v0.15.0) (2026-10-30)


### Features

* **release:** publish Linux Nix closures and a Windows x64 installer ([#248](https://github.com/iExalt/paseo/issues/248)) ([f2103f3](https://github.com/iExalt/paseo/commit/f2103f321c53b35cd8b604e1a25f343fa287ccf0))


### Performance Improvements

* **nix:** keep the npm deps hash stable across version bumps ([#256](https://github.com/iExalt/paseo/issues/256)) ([25fb614](https://github.com/iExalt/paseo/commit/25fb614e438ab8f0926284467cc2fcbc25478cd6))

## [0.14.0](https://github.com/iExalt/paseo/compare/paseo-v0.13.1...paseo-v0.14.0) (2026-10-30)


### Features

* **app:** drop the unused diff prototype and report APK sizes per release ([#249](https://github.com/iExalt/paseo/issues/249)) ([b2db9a9](https://github.com/iExalt/paseo/commit/b2db9a9cd62a33862b1915890a68ef2caf3d8d28))
* **app:** shrink the Android release with R8, keeping names ([#250](https://github.com/iExalt/paseo/issues/250)) ([b267f18](https://github.com/iExalt/paseo/commit/b267f1890c9f9aa8289dc632c5f37725ed351414))
* update Android by zstd APK delta before the gzip sidecar ([#246](https://github.com/iExalt/paseo/issues/246)) ([390a128](https://github.com/iExalt/paseo/commit/390a128bdba8c8f6b1d91c5cffa32d479c5f67b4))

## [0.13.1](https://github.com/iExalt/paseo/compare/paseo-v0.13.0...paseo-v0.13.1) (2026-10-29)


### Bug Fixes

* **app:** remove worktree setup popup remnants ([#244](https://github.com/iExalt/paseo/issues/244)) ([77bdc5e](https://github.com/iExalt/paseo/commit/77bdc5e2d04eb615074abed695fb69cffbd38e70))

## [0.13.0](https://github.com/iExalt/paseo/compare/paseo-v0.12.1...paseo-v0.13.0) (2026-10-29)


### Features

* compress fork update downloads (Android .apk.gz, Nix desktop deltas) ([#241](https://github.com/iExalt/paseo/issues/241)) ([6184453](https://github.com/iExalt/paseo/commit/61844532ddbb89b4f935381c6e627353b2238ade))


### Bug Fixes

* **app:** bundle Nerd Fonts 3.5.1 Meslo so newer terminal icons render ([#239](https://github.com/iExalt/paseo/issues/239)) ([a3f1181](https://github.com/iExalt/paseo/commit/a3f11814539f29fc91545420021e9cf7473990e4))

## [0.12.1](https://github.com/iExalt/paseo/compare/paseo-v0.12.0...paseo-v0.12.1) (2026-10-26)


### Bug Fixes

* **app:** keep Android fork update downloads running in the background ([#238](https://github.com/iExalt/paseo/issues/238)) ([fa40568](https://github.com/iExalt/paseo/commit/fa405683e7ad916cf015f698425597fc700eae62))
* **app:** restore tab drag-to-split on web and hide editor settings on native ([#235](https://github.com/iExalt/paseo/issues/235)) ([182b5fa](https://github.com/iExalt/paseo/commit/182b5fa09f6ef96f814f9c447b036a3ba730efc9))
* **cli:** encode terminal send-keys for the terminal's input mode ([#237](https://github.com/iExalt/paseo/issues/237)) ([7715914](https://github.com/iExalt/paseo/commit/771591434a81d06b8a696aad4dc5dcd3c2995ce7))

## [0.12.0](https://github.com/iExalt/paseo/compare/paseo-v0.11.1...paseo-v0.12.0) (2026-10-26)


### Features

* **app:** bundle MesloLGS NF so terminal icons render everywhere ([#229](https://github.com/iExalt/paseo/issues/229)) ([5faba85](https://github.com/iExalt/paseo/commit/5faba853f8c31bad743e2b92d0c11de5ef0009dc))

## [0.11.1](https://github.com/iExalt/paseo/compare/paseo-v0.11.0...paseo-v0.11.1) (2026-10-26)


### Bug Fixes

* **app:** keep a focused review editor above the keyboard ([#225](https://github.com/iExalt/paseo/issues/225)) ([54f6054](https://github.com/iExalt/paseo/commit/54f6054c19653bc58d0f4a7e728b06a6b19ea9f9))
* **app:** keep an unsaved review comment when another line is tapped ([#223](https://github.com/iExalt/paseo/issues/223)) ([ff9bf10](https://github.com/iExalt/paseo/commit/ff9bf102183d1c84dbc6caf7b4422b04a769c0f0))
* **app:** show the real sidebar shortcuts in toggle tooltips ([#222](https://github.com/iExalt/paseo/issues/222)) ([dcfa12c](https://github.com/iExalt/paseo/commit/dcfa12cb65af364d954817836b6be7cab5e0bb00))
* **app:** stop message text taking focus from a removed input ([#226](https://github.com/iExalt/paseo/issues/226)) ([067e4c0](https://github.com/iExalt/paseo/commit/067e4c0e8e16cf0fb8834db4cac6c2ab0b41e91b))


### Performance Improvements

* **app:** paint native terminal echo without timer and frame waits ([#227](https://github.com/iExalt/paseo/issues/227)) ([01f0b4f](https://github.com/iExalt/paseo/commit/01f0b4fcc4239c1253757d8816d524d52a816cf6))
* **app:** re-render only changed native terminal rows ([#228](https://github.com/iExalt/paseo/issues/228)) ([a31a581](https://github.com/iExalt/paseo/commit/a31a58171793b803d2470ecaaa48128ef0c63a6d))

## [0.11.0](https://github.com/iExalt/paseo/compare/paseo-v0.10.0...paseo-v0.11.0) (2026-10-25)


### Features

* **app:** deliver hardware keyboard terminal keys on iPad ([#212](https://github.com/iExalt/paseo/issues/212)) ([67b70f9](https://github.com/iExalt/paseo/commit/67b70f9fda8d56906421369000701d9f5c2ce947))
* **app:** select text in the native diff view ([#207](https://github.com/iExalt/paseo/issues/207)) ([fa29317](https://github.com/iExalt/paseo/commit/fa29317de0499ecf395165b0d1a955f46fe9b9b5))
* **app:** show API spend in the Usage modal ([#196](https://github.com/iExalt/paseo/issues/196)) ([353c0af](https://github.com/iExalt/paseo/commit/353c0afdbf2d604443b2185a9e494a4c888158c7))
* **app:** trace native terminal input order and echo latency ([#216](https://github.com/iExalt/paseo/issues/216)) ([960c7cc](https://github.com/iExalt/paseo/commit/960c7cc7298a7b194ab001f7b21d2bbcae3a85cc))
* **ci:** replay rename/rename and upstream-side resolutions in rebase-dev ([#199](https://github.com/iExalt/paseo/issues/199)) ([9ad1569](https://github.com/iExalt/paseo/commit/9ad1569ec3aa6dbac49543c7cece73c86749cd7b))
* title agent notifications with the thread title ([#218](https://github.com/iExalt/paseo/issues/218)) ([959507e](https://github.com/iExalt/paseo/commit/959507ef6a00e30b438eadeb7a48fbd12dc6b286))


### Bug Fixes

* **app:** deliver hardware keyboard terminal keys on Android ([#206](https://github.com/iExalt/paseo/issues/206)) ([c9820c2](https://github.com/iExalt/paseo/commit/c9820c2943558dca855abdd2ee34aa90df71f008))
* **app:** keep reading position across rotation after outline jump ([#205](https://github.com/iExalt/paseo/issues/205)) ([9d065a8](https://github.com/iExalt/paseo/commit/9d065a8b2e40ba593cc31d67f25a1175ade95d41))
* **app:** keep the native review editor usable in narrow split diffs ([#208](https://github.com/iExalt/paseo/issues/208)) ([fae6324](https://github.com/iExalt/paseo/commit/fae6324b10746353d0e090cbfa2027e8a17a8b20))
* **app:** keep the settings sidebar above the bottom system inset ([#204](https://github.com/iExalt/paseo/issues/204)) ([96ccbd1](https://github.com/iExalt/paseo/commit/96ccbd19f2b56f6350e8bf36d58f9050a7ca00bb))
* **app:** load the transcript hole after an outline jump on web ([#209](https://github.com/iExalt/paseo/issues/209)) ([9b38c3f](https://github.com/iExalt/paseo/commit/9b38c3f65395d7048a44c6f2c2f0eb4aed7c66ac))
* **app:** menu button shows the sidebar over an Explorer it cannot share width with ([#217](https://github.com/iExalt/paseo/issues/217)) ([3ab97f9](https://github.com/iExalt/paseo/commit/3ab97f9ae3de37078c939f94e44e80f047c947a6))
* **app:** omit hunk headers from diff select all and range copy ([#219](https://github.com/iExalt/paseo/issues/219)) ([86aeac0](https://github.com/iExalt/paseo/commit/86aeac0e8943e2556b38905efc9043cc5d30f137))
* **app:** report reading position on native for the outline rail ([#203](https://github.com/iExalt/paseo/issues/203)) ([afe7be5](https://github.com/iExalt/paseo/commit/afe7be5572b5542c2b4cfc02e13309a504cd6e22))
* **app:** send Android terminal keys exactly once ([#221](https://github.com/iExalt/paseo/issues/221)) ([c7b5cc5](https://github.com/iExalt/paseo/commit/c7b5cc53b71e02b6fec0702002b52aed0efd0460))
* **app:** stack narrow split review threads and close the editor on Back ([#213](https://github.com/iExalt/paseo/issues/213)) ([ca3fb3f](https://github.com/iExalt/paseo/commit/ca3fb3fa508d9831724940031dd3af9e237020c6))
* **app:** use web 8 px reading line for native outline tick ([#215](https://github.com/iExalt/paseo/issues/215)) ([1c6fc63](https://github.com/iExalt/paseo/commit/1c6fc63709a75a9e97cf4a96ce14cadd1754ff10))
* **cli:** load node types in cli tsconfig ([#211](https://github.com/iExalt/paseo/issues/211)) ([7e2fee4](https://github.com/iExalt/paseo/commit/7e2fee4979642e0fd4e32d65774e6c4e03c1825d))
* **server:** notify on a held send's own turn, not the turn it waited behind ([#202](https://github.com/iExalt/paseo/issues/202)) ([273fea3](https://github.com/iExalt/paseo/commit/273fea304ce540e15603169be38bc018378fa02e))
* **server:** stop re-emitting streamed Claude blocks from per-block snapshots ([#220](https://github.com/iExalt/paseo/issues/220)) ([7af3c8f](https://github.com/iExalt/paseo/commit/7af3c8fe11b0ec8772d415962a999a0866300c9b))
* **skills:** quit Paseo with SIGTERM in update-nix-paseo restart command ([#194](https://github.com/iExalt/paseo/issues/194)) ([77440ff](https://github.com/iExalt/paseo/commit/77440ffe7fb6aa34852cb985da8e1e9597807071))

## [0.10.0](https://github.com/iExalt/paseo/compare/paseo-v0.9.0...paseo-v0.10.0) (2026-10-18)


### Features

* **cli:** choose queue, steer or interrupt for agent sends to a running agent ([#192](https://github.com/iExalt/paseo/issues/192)) ([5bd53f9](https://github.com/iExalt/paseo/commit/5bd53f93cf473b0d62699685325257cee2239527))
* **codex:** include native subagent threads in chat cost ([#193](https://github.com/iExalt/paseo/issues/193)) ([3ad767d](https://github.com/iExalt/paseo/commit/3ad767d5554ba87648d27f208ceee0d75e12735f))
* **skills:** add update-nix-paseo skill for staging and activating fork releases ([#191](https://github.com/iExalt/paseo/issues/191)) ([376b4d6](https://github.com/iExalt/paseo/commit/376b4d6403b7dd42bbb70d94da50edb7f226ab49))


### Bug Fixes

* **app:** match tab close confirmations to mobile layout ([#189](https://github.com/iExalt/paseo/issues/189)) ([36bb237](https://github.com/iExalt/paseo/commit/36bb237ae62b86295d3e907d54b561776e8f2bde))

## [0.9.0](https://github.com/iExalt/paseo/compare/paseo-v0.8.0...paseo-v0.9.0) (2026-10-18)


### Features

* show API spend by provider in Settings &gt; Usage ([#187](https://github.com/iExalt/paseo/issues/187)) ([983f3f5](https://github.com/iExalt/paseo/commit/983f3f5bac2cffc80ddc5837c601c7213fb4e456))


### Bug Fixes

* **ci:** run releases on dev so the next one reads their Android caches ([#186](https://github.com/iExalt/paseo/issues/186)) ([baa39ef](https://github.com/iExalt/paseo/commit/baa39efd14fc272423155d1b495751d76320df8f))

## [0.8.0](https://github.com/iExalt/paseo/compare/paseo-v0.7.0...paseo-v0.8.0) (2026-10-17)


### Features

* keep, report and show agent session cost ([#184](https://github.com/iExalt/paseo/issues/184)) ([0c730a4](https://github.com/iExalt/paseo/commit/0c730a47fbcad16cdf7cdd7087c248b8816599da))

## [0.7.0](https://github.com/iExalt/paseo/compare/paseo-v0.6.0...paseo-v0.7.0) (2026-10-17)


### Features

* **app:** copy session ID from workspace menus ([#172](https://github.com/iExalt/paseo/issues/172)) ([868ac7b](https://github.com/iExalt/paseo/commit/868ac7bd60163672eae0e84695431c50e8023002))
* **app:** fold finished subagents out of the subagents track ([#177](https://github.com/iExalt/paseo/issues/177)) ([f513d0b](https://github.com/iExalt/paseo/commit/f513d0beba9fcb57c45f42c27729194e4f7cb7b2))


### Bug Fixes

* **app:** fire the first tap in Android bottom sheets ([#178](https://github.com/iExalt/paseo/issues/178)) ([f7fa329](https://github.com/iExalt/paseo/commit/f7fa32946b2bc3dba82906f269b9547b4b50d948))
* **app:** keep the find code block unwrapped so marking a match does not shift it ([#181](https://github.com/iExalt/paseo/issues/181)) ([faf5215](https://github.com/iExalt/paseo/commit/faf5215d96c71e723ae8e49b3b186499547e3346))
* **app:** let the Android soft keyboard Return insert a newline ([#174](https://github.com/iExalt/paseo/issues/174)) ([0a63f57](https://github.com/iExalt/paseo/commit/0a63f5703bd060161838061c5de35a567158c423))
* **app:** read sheet focus from expo-router so compact sheets open ([#182](https://github.com/iExalt/paseo/issues/182)) ([9df6b7b](https://github.com/iExalt/paseo/commit/9df6b7be8cb67f3815460ae2a9fb2cc452699947))
* **app:** steer instead of interrupting when a send skips the queue ([#175](https://github.com/iExalt/paseo/issues/175)) ([486ff1c](https://github.com/iExalt/paseo/commit/486ff1cffd9308fb7457f366e8dacfa0ac761a4f))
* **app:** stop the settings icon flash on Android ([#179](https://github.com/iExalt/paseo/issues/179)) ([5287c2b](https://github.com/iExalt/paseo/commit/5287c2b44379836a4411584dd892cce5dddd5e44))
* **ci:** allow runner swap on release tag pushes ([#168](https://github.com/iExalt/paseo/issues/168)) ([ea76afd](https://github.com/iExalt/paseo/commit/ea76afd4dd1597ea4beb6572c7d3cf59129af8b1))
* **ci:** deflake rebase-dev rerere and repair submission browser specs ([#183](https://github.com/iExalt/paseo/issues/183)) ([9747c6b](https://github.com/iExalt/paseo/commit/9747c6b9880d4b50b5aa3c5fca8135ad376d67a8))
* **ci:** unblock rebase-dev on current dev and upstream ([#164](https://github.com/iExalt/paseo/issues/164)) ([421cefb](https://github.com/iExalt/paseo/commit/421cefb728e12c841fbf278367da8f3cdbe7aa56))
* **server:** rewind Claude conversations in place instead of forking ([#173](https://github.com/iExalt/paseo/issues/173)) ([935c093](https://github.com/iExalt/paseo/commit/935c09372b142807727f94a5c64180fc49813c2e))

## [0.6.0](https://github.com/iExalt/paseo/compare/paseo-v0.5.0...paseo-v0.6.0) (2026-10-17)


### Features

* **app:** close desktop and mobile parity gaps ([#161](https://github.com/iExalt/paseo/issues/161)) ([669d95c](https://github.com/iExalt/paseo/commit/669d95cd2b4cce80655d79555258b31955add7fa))


### Bug Fixes

* **desktop:** install the Nix app as a real /Applications copy ([#163](https://github.com/iExalt/paseo/issues/163)) ([bd240c0](https://github.com/iExalt/paseo/commit/bd240c0f8385fc4b26e8ed6aeaff96663e48d782))
* **server:** defer a steer the provider cannot take instead of interrupting ([#165](https://github.com/iExalt/paseo/issues/165)) ([dd7346c](https://github.com/iExalt/paseo/commit/dd7346ca153182677afe4995c32b5226f282780e))

## [0.5.0](https://github.com/iExalt/paseo/compare/paseo-v0.4.2...paseo-v0.5.0) (2026-10-16)


### Features

* **app:** show Android fork updates in the sidebar and remember them ([2754cfb](https://github.com/iExalt/paseo/commit/2754cfb4a6a9cfa5dde054f5f978365ec941e6a3))

## [0.4.2](https://github.com/iExalt/paseo/compare/paseo-v0.4.1...paseo-v0.4.2) (2026-10-16)


### Performance Improvements

* **app:** draw plain SVG icons straight to the hardware canvas on Android ([ca00020](https://github.com/iExalt/paseo/commit/ca0002056368bafebf85300d2444430fb32d93b5))
* **app:** load older chat history two screens before the top on mobile ([9512251](https://github.com/iExalt/paseo/commit/951225129c55f726f6341d56f8403af93b365ed5))
* **app:** skip Reanimated work for events no worklet handles on Android ([9678cbb](https://github.com/iExalt/paseo/commit/9678cbb480ccd09e09eb6812aaa473f4acfc84f9))

## [0.4.1](https://github.com/iExalt/paseo/compare/paseo-v0.4.0...paseo-v0.4.1) (2026-10-16)


### Bug Fixes

* **desktop:** offer a newer release over a stale staged download ([4da57a7](https://github.com/iExalt/paseo/commit/4da57a7c0b69aec37086f861fb04433c91923dfe))

## [0.4.0](https://github.com/iExalt/paseo/compare/paseo-v0.3.2...paseo-v0.4.0) (2026-10-16)


### Features

* **app:** keep running status rings still under reduced motion ([b973bd7](https://github.com/iExalt/paseo/commit/b973bd73fa4c8767d31106a4cdaf3155d52c73c8))


### Bug Fixes

* **app:** report a lost replica directory read as a miss ([0bc7f83](https://github.com/iExalt/paseo/commit/0bc7f838f518c5f98b39e12739415d050906478f))
* **app:** report unanswerable replica directory reads as misses ([c635af9](https://github.com/iExalt/paseo/commit/c635af90643cc23ec896c038116e09e8e5dc2e02))
* **app:** retry a failed replica index load and handle scan errors ([1b6efaf](https://github.com/iExalt/paseo/commit/1b6efafaf733ac3fb79e1fea18b02ab059600d50))
* **app:** scope replica cache read conflicts to the rows being read ([a0bd352](https://github.com/iExalt/paseo/commit/a0bd35228bf8eaf5a8a242a833a8d911c89ab0f6))


### Performance Improvements

* **app:** apply non-layout animated props without a shadow-tree commit on Android ([622cbaf](https://github.com/iExalt/paseo/commit/622cbafd8220fb3e31f57796b20d30bc0abed46c))
* **app:** commit the stream state and timeline cursor in one store write ([7b01025](https://github.com/iExalt/paseo/commit/7b0102552acaea5586627b06e94cb9a5b312f1d6))
* **app:** count replica row bytes with a native encoder ([5bcdeeb](https://github.com/iExalt/paseo/commit/5bcdeeba39d0b37253109248d4a5ed933ff6db4f))
* **app:** drop per-row component and query churn from chat rows ([6df8687](https://github.com/iExalt/paseo/commit/6df86876941eead2b230c52b0ae2bcf6a19ab6f3))
* **app:** index replica rows by size without loading payloads ([b85da98](https://github.com/iExalt/paseo/commit/b85da9814c1c97c53e448c45aeb02d149cdda9cc))
* **app:** join the live head into replica timelines only when persisting ([bac7296](https://github.com/iExalt/paseo/commit/bac72967fbb8ead75d3bec17e83762a1ed51cdef))
* **app:** keep chat presentation caches warm across ticks and remounts ([3b707b1](https://github.com/iExalt/paseo/commit/3b707b1f23651e5a48676da11868c408ef9f0c64))
* **app:** restore timeline tasks without copying the history ([5b7cb22](https://github.com/iExalt/paseo/commit/5b7cb22781788ecc64fae8dc19df9bdd9cecc47b))
* **app:** skip collapsed project status rescans on stream commits ([f42fc7f](https://github.com/iExalt/paseo/commit/f42fc7f5126cc67bd259a83ec49e08b5b0905a1c))
* **app:** skip per-frame selector rescans for agent visibility, subagents and favicon ([69a489b](https://github.com/iExalt/paseo/commit/69a489b75b14ffcf8246c0ef26da9700c989c967))
* **app:** skip the definition re-parse for blocks that cannot be definitions ([4e7fa81](https://github.com/iExalt/paseo/commit/4e7fa8112c192c3e90705e5c6e9a0eba94c63758))
* **app:** stop hidden chats from rendering on their agent's stream commits ([0c804eb](https://github.com/iExalt/paseo/commit/0c804ebc200d04911a7210cfcee2a682c8e4e6f9))
* **app:** stop hidden status rings from driving a per-frame UI-thread commit ([50bda1b](https://github.com/iExalt/paseo/commit/50bda1bfe977559b96eda5781de46efb6cfa580b))
* **app:** trim per-render and per-persist history scans ([09da314](https://github.com/iExalt/paseo/commit/09da314cbca3e74451a91ddd1e7929dc928939b4))
* **relay:** add a sliced NaCl box open that yields between slices ([a4649a9](https://github.com/iExalt/paseo/commit/a4649a91ba6aa59fbbd08da96c574f7047a10645))
* **relay:** decode base64 frames with the runtime's native decoder ([1713e3b](https://github.com/iExalt/paseo/commit/1713e3bab0fcaf80f4993021672ff202167a679a))
* **relay:** decrypt large frames in slices behind an ordered receive chain ([03ce16e](https://github.com/iExalt/paseo/commit/03ce16e1c8d09647fcdbd1bf570424a9bbdaae77))

## [0.3.2](https://github.com/iExalt/paseo/compare/paseo-v0.3.1...paseo-v0.3.2) (2026-10-16)


### Bug Fixes

* **app:** spin the update icon and show transfer progress on its button ([671b571](https://github.com/iExalt/paseo/commit/671b571a0fb4b94eb9f530771b5bd5c17dfede82))

## [0.3.1](https://github.com/iExalt/paseo/compare/paseo-v0.3.0...paseo-v0.3.1) (2026-10-16)


### Bug Fixes

* **app:** style Transfer preferences like the other About rows ([77c4bb6](https://github.com/iExalt/paseo/commit/77c4bb68a5baf4e32c6bcbbd82b39c612a04e402))

## [0.3.0](https://github.com/iExalt/paseo/compare/paseo-v0.2.2...paseo-v0.3.0) (2026-10-16)


### Features

* **desktop:** one-button Nix updates with an hourly background download ([4cc0b0a](https://github.com/iExalt/paseo/commit/4cc0b0a8f6ddb6dc211e76d3463e606fa3c4367e))


### Bug Fixes

* **ci:** read every page of the proposal PR history ([83de49c](https://github.com/iExalt/paseo/commit/83de49c19c67a0ca9ee5483cd4ed37fce67fb15b))
* **desktop:** run one Nix update flow at a time ([befbcff](https://github.com/iExalt/paseo/commit/befbcff6b2770482846c3330cf3c1ce6782aeca7))

## [0.2.2](https://github.com/iExalt/paseo/compare/paseo-v0.2.1...paseo-v0.2.2) (2026-10-15)


### Bug Fixes

* **app:** hide decorative SVGs from accessibility with web-safe props ([c823dff](https://github.com/iExalt/paseo/commit/c823dffbd1a467d1d66fb0c56a07af3b66cd0264))
* **app:** stop showing the worktree setup callout ([bf31f96](https://github.com/iExalt/paseo/commit/bf31f961a4e9938ab4fba784616a61372fcdcd46))
* **app:** stop withUnistyles forwarding uniProps to DOM elements on web ([96f079e](https://github.com/iExalt/paseo/commit/96f079e75d1c38a6c572b97c361a0e01083ab23a))
* **ci:** wait out a stale proposal ref read after the push ([95ebcde](https://github.com/iExalt/paseo/commit/95ebcde9c496156cf20ab3870533dc42bdb45df5))


### Performance Improvements

* **nix:** bundle the macOS web export with two Metro workers ([2bdfc6d](https://github.com/iExalt/paseo/commit/2bdfc6dc08d2d3acb7535756dbcbbbbf5a677fa5))

## [0.2.1](https://github.com/iExalt/paseo/compare/paseo-v0.2.0...paseo-v0.2.1) (2026-10-15)


### Features

* **app:** default first-use send to queue and tool calls to summary ([52b653d](https://github.com/iExalt/paseo/commit/52b653d1751afdea1e63b062e6a0e2c74a2a056a))


### Bug Fixes

* **ci:** count every asar extraction failure in the macOS smoke ([eb19932](https://github.com/iExalt/paseo/commit/eb19932c9478dbecf166e020dcb0bf1bae945d98))
* **ci:** parse retry-after without a pipeline ([225c370](https://github.com/iExalt/paseo/commit/225c3701294a91fd8e9992fe0c95984a6d718d05))
* **ci:** report GitHub's response when creating a release or asset fails ([51b77d1](https://github.com/iExalt/paseo/commit/51b77d1d8f8d3330cbb5519e74ed1ebb72daeab5))
* **ci:** resend the release payload from a file on a create retry ([7e39089](https://github.com/iExalt/paseo/commit/7e390898d4164886ca6bc28f9add788355d886d6))
* **ci:** upload ccache debug logs only when packing succeeded ([942f117](https://github.com/iExalt/paseo/commit/942f117ab1a6aaf7dc779b81c9de00ecf2b4155f))
* **nix-update:** register only the active bundle and prune old generations ([b69859c](https://github.com/iExalt/paseo/commit/b69859c98c13887e6571b8e4e9d36dd2dfb38b51))


### Documentation

* **ci:** explain how to ship a release at a chosen version ([bf4e4d2](https://github.com/iExalt/paseo/commit/bf4e4d22b26b51f8be5fe831f04411db167bfa06))

## [0.2.0](https://github.com/iExalt/paseo/compare/paseo-v0.1.4...paseo-v0.2.0) (2026-10-15)


### Features

* **ci:** derive the release boundary from the latest signed release ([8bdc5fd](https://github.com/iExalt/paseo/commit/8bdc5fd1173c0d63a80537c1e19482395cc40fce))
* **protocol:** accept two-cell fork release manifest schema 3 ([4727d61](https://github.com/iExalt/paseo/commit/4727d61cb3acc857aa0e3793381aefe9eb41f840))


### Performance Improvements

* **ci:** attest Linux predecessor caches and key them on the fixture alone ([9ab7fac](https://github.com/iExalt/paseo/commit/9ab7fac797ac35ea30173e0959a438003894d4c2))
* **ci:** attest Windows predecessor caches and key them on the fixture alone ([af76c56](https://github.com/iExalt/paseo/commit/af76c56325268ac60a660b6c6f85ac611eb82ad4))


### Miscellaneous Chores

* release 0.2.0 ([c283986](https://github.com/iExalt/paseo/commit/c283986612fd1d0c34ceb6dc279bff03ea16cbec))

## [0.1.4](https://github.com/iExalt/paseo/compare/paseo-v0.1.3...paseo-v0.1.4) (2026-10-15)


### Bug Fixes

* **ci:** degrade candidate cache failures to a miss ([e29298c](https://github.com/iExalt/paseo/commit/e29298c0a652676fa324522a83317055cfd561aa))
* **ci:** fetch Electron in the lane that runs the desktop units ([b3d289a](https://github.com/iExalt/paseo/commit/b3d289a8b7b97d0e3cb5d87a2310f3d4b6f984ec))
* **ci:** key the Android build cache on the lock alone ([8cb5517](https://github.com/iExalt/paseo/commit/8cb551762b4a4592e2002f4684c977bafb955852))
* **ci:** read the ccache version Ubuntu 24.04 ships ([05bbbe0](https://github.com/iExalt/paseo/commit/05bbbe0a1852e5dc0dd29e432286d3376acffb72))
* **ci:** revoke Dev Drive trust when Defender detaches ([5899667](https://github.com/iExalt/paseo/commit/5899667c929b8fa56c722c4f88c2ed9f0611c782))
* **desktop:** sign the Nix macOS bundle as Paseo so notifications deliver ([faeb8e8](https://github.com/iExalt/paseo/commit/faeb8e8110f3ed6f9901bccbaa17a0c13827ee5a))


### Performance Improvements

* **ci:** balance server test shards by recorded duration ([30b3a49](https://github.com/iExalt/paseo/commit/30b3a494a3fd2afcc6352e0c1821a9e3be4f1d50))
* **ci:** compile the fork APK's native code through an attested ccache ([70ac61a](https://github.com/iExalt/paseo/commit/70ac61afb518bd5bef690bcac52ee1ec004fbb47))
* **ci:** issue signing, import and cross-check grants alongside their producers ([7bd0fbe](https://github.com/iExalt/paseo/commit/7bd0fbe9af4948846d598d4cc04f0ec8afa42f8c))
* **ci:** order shard ties by code unit, not locale ([e14ff89](https://github.com/iExalt/paseo/commit/e14ff89ad5905d0f223711d3f68a659b19010964))
* **ci:** restore attested installed dependencies for Windows arm64 candidates ([851bff1](https://github.com/iExalt/paseo/commit/851bff14ec3c10643ef22868dffdca3218445ba2))
* **ci:** reuse attested Gradle build outputs for the fork APK ([a76f747](https://github.com/iExalt/paseo/commit/a76f747db88ce8ed4f70a3d62a7b8072189e7869))
* **ci:** start native candidate builds alongside re-verification ([089472f](https://github.com/iExalt/paseo/commit/089472f8a0886e145acc3ff74421a929c9b71b4d))
* **ci:** trust the Windows arm64 build Dev Drive ([9f64b94](https://github.com/iExalt/paseo/commit/9f64b94fd675c9c4c91d8f5ce8b1db0d326f4bff))
* **ci:** verify candidate draft assets four at a time ([bea6d1d](https://github.com/iExalt/paseo/commit/bea6d1d9436d6c8014990ad086d7c90cd424124e))

## [0.1.3](https://github.com/iExalt/paseo/compare/paseo-v0.1.2...paseo-v0.1.3) (2026-10-14)


### Bug Fixes

* **ci:** install Electron before parallel desktop units ([4385eda](https://github.com/iExalt/paseo/commit/4385eda742a038a2b130060bccd0f4145b8ee135))
* **release:** wait for the pulls API to report the pushed proposal head ([9f99ffe](https://github.com/iExalt/paseo/commit/9f99ffea89eb873d243979c5140c5620f4c30668))


### Performance Improvements

* **ci:** keep one dependency cache across runner image rollouts ([b1792e5](https://github.com/iExalt/paseo/commit/b1792e5e6a22fe3edb6c7fd5d4e0f467ef601391))

## [0.1.2](https://github.com/iExalt/paseo/compare/paseo-v0.1.1...paseo-v0.1.2) (2026-10-14)


### Features

* **ci:** recover failed candidate jobs by rerunning them in the same run ([591f37c](https://github.com/iExalt/paseo/commit/591f37cbf694d94610b5a8b0e726082dea6642aa))


### Bug Fixes

* **ci:** bind publish checks to fresh draft bytes ([f3c8064](https://github.com/iExalt/paseo/commit/f3c80649b3c1051f00c7ed2c91fd5bf151c414ba))
* **ci:** prefetch only the fixed outputs the Nix build will build ([ab6b9e8](https://github.com/iExalt/paseo/commit/ab6b9e89a40d5094b27bd0a125887857b5e89154))
* **ci:** refresh the dependency cache only from the current dev head ([42ce214](https://github.com/iExalt/paseo/commit/42ce2144705c02efd0ec26131f315483573456b5))
* **ci:** refuse carried grants once a candidate is no longer live ([1bb0fe9](https://github.com/iExalt/paseo/commit/1bb0fe9f77164ea943ccc17f50648cb1ad1169f8))
* **ci:** require release sources to change their release configuration ([dc79a6c](https://github.com/iExalt/paseo/commit/dc79a6cbb228b32b1b535f2a0db8b27ab927b6ec))
* **ci:** retry hash-pinned Nix fetches before candidate builds ([9e86318](https://github.com/iExalt/paseo/commit/9e863181409baefb772be439884526a9d8eaf0a6))
* **ci:** retry npm fetches when refreshing the dependency cache ([043f160](https://github.com/iExalt/paseo/commit/043f160f8202c2fc96be4e1c8b8ebec34d51f055))
* **ci:** start candidate and deep runs only for release changes ([7d63781](https://github.com/iExalt/paseo/commit/7d63781f66e86785a770cdf87a77ea1c327c034f))
* **ci:** widen limits with under 25% observed headroom ([5b6ede7](https://github.com/iExalt/paseo/commit/5b6ede7f1f1b9190ce97453403deb64221beef4e))
* **nix:** bound updater fetches and keep the running version visible ([35af442](https://github.com/iExalt/paseo/commit/35af4427ef02fd4af15768eaea94e81052fb7cfb))
* **nix:** check desktop updates without the rate-limited releases API ([2270b08](https://github.com/iExalt/paseo/commit/2270b08b74369306285e74eedc4caee131e1b7d1))


### Performance Improvements

* **ci:** let predecessor caches for different platforms prewarm together ([40060ee](https://github.com/iExalt/paseo/commit/40060eef479720467c4d639f1c80605db4e1d5b9))
* **ci:** restore installed dependencies in routine lanes ([ea33b42](https://github.com/iExalt/paseo/commit/ea33b421b8d4071997402513c2d8e0587ca3c9bf))
* **ci:** shard app units and use four vitest workers per lane ([3222fac](https://github.com/iExalt/paseo/commit/3222facab2656418bb9756aaec667d070172e17a))


### Miscellaneous Chores

* **release:** release 0.1.2 ([24838d3](https://github.com/iExalt/paseo/commit/24838d3ef9554e70bdf73539185c9c7a4a308739))

## [0.1.1](https://github.com/iExalt/paseo/compare/paseo-v0.1.0...paseo-v0.1.1) (2026-10-13)


### Bug Fixes

* **ci:** test upgrades from sanitized 0.1.0 history ([5898f92](https://github.com/iExalt/paseo/commit/5898f92646d4a2985de10f9e4259601cb54dcc16))

## 0.1.0 (2026-10-12)


### Features

* **ci:** admit paired native receipts after signing and runtime proof ([6c667c2](https://github.com/iExalt/paseo/commit/6c667c2edef69e5973c374597b0142513f603a65))
* **ci:** admit product receipts from trusted artifact transfers ([26d5a63](https://github.com/iExalt/paseo/commit/26d5a6346e7eab6bfb2175cf28f1fd683bcdac66))
* **ci:** admit signed Linux Nix artifacts through trusted transfer ([e21e501](https://github.com/iExalt/paseo/commit/e21e501323c61c62b54cb9eb34167f16646626f1))
* **ci:** authenticate immutable candidate draft authority ([972bafe](https://github.com/iExalt/paseo/commit/972bafe3d58b5be09ce298daf8cd5abe027160c4))
* **ci:** authenticate paired builds and native runtime attempts ([bf47459](https://github.com/iExalt/paseo/commit/bf474592eb084cb76eb629eb48a897e062f3018c))
* **ci:** bind release PR checks to exact checkout receipts ([57786d5](https://github.com/iExalt/paseo/commit/57786d5481f94499ed3f6ff96924d6963ec25d4e))
* **ci:** coordinate and sign complete unpublished candidate matrix ([39c2f70](https://github.com/iExalt/paseo/commit/39c2f7050a8825e4736dc7810c4c41fe857d9260))
* **ci:** export and verify signed Linux Nix candidate closures ([fd42bbd](https://github.com/iExalt/paseo/commit/fd42bbd431bbcb53f1c353c0ddd720fe9399dcd6))
* **ci:** export exact native candidate product packages ([247ff3f](https://github.com/iExalt/paseo/commit/247ff3f50c3e2656ac6748b04551b23d91d176ec))
* **ci:** gate workers and require the complete candidate matrix ([123cbd4](https://github.com/iExalt/paseo/commit/123cbd4e93b405315c9d8a93d932f9d90416ef8d))
* **ci:** guard independent release proposals with scoped App identity ([679209f](https://github.com/iExalt/paseo/commit/679209f378b1c065f23c27c49a24477bbcb0b8ba))
* **ci:** isolate trusted candidate issuance and retries ([0ead83b](https://github.com/iExalt/paseo/commit/0ead83b09d9dbc89e7ecde4ffaabc919e0c8a64e))
* **ci:** stream immutable packages within admitted attempts ([7d4feb6](https://github.com/iExalt/paseo/commit/7d4feb67f3a2bacc870eecfab25e5ff51fac8f55))
* **ci:** verify every candidate routine and deep lane ([d45683f](https://github.com/iExalt/paseo/commit/d45683fd3ef08b4541917294c997bc557806f77f))


### Bug Fixes

* **ci:** activate pinned hosted Node through mise ([9e4b5e5](https://github.com/iExalt/paseo/commit/9e4b5e5fb7c326af9526de3b1615588d83e3dcd5))
* **ci:** align native workers with coordinator authority ([70f6fed](https://github.com/iExalt/paseo/commit/70f6fed5fcdbb88240bc5e3edefe7422b40537e1))
* **ci:** align verification dependency request bounds ([5cf5d20](https://github.com/iExalt/paseo/commit/5cf5d2043e30c7aaa2d1f6f009a0747bbe8b1577))
* **ci:** bind candidate authority to source version graph ([4e41229](https://github.com/iExalt/paseo/commit/4e41229043d0b156af5bd79c5b1e7b6d31e8d1e4))
* **ci:** bind candidate run branch to original merged event ([2aef637](https://github.com/iExalt/paseo/commit/2aef63740062a53f903ab1bd0db91aa7150d37af))
* **ci:** bind invoked native controls and reject unexpected job topology ([c0013d6](https://github.com/iExalt/paseo/commit/c0013d6f6be6019a4a67b9c5b375b8fc35cb2356))
* **ci:** bound stalled dependency requests ([25f7027](https://github.com/iExalt/paseo/commit/25f702751eda09d3fc32cf41e54dfaa988e9c527))
* **ci:** clean Linux signing key after interrupted exports ([45c5be1](https://github.com/iExalt/paseo/commit/45c5be1981b8d41c023621cc4231f24e9fb6c640))
* **ci:** make completed feasibility probes manual-only ([8eec80e](https://github.com/iExalt/paseo/commit/8eec80e5eefbb406c793eea338924a5e753231aa))
* **ci:** preserve bootstrap evidence across unreachable history ([121258c](https://github.com/iExalt/paseo/commit/121258cb637f557baadf49f70540c76407465cc6))
* **ci:** preserve release engine changelog formatting ([07b997d](https://github.com/iExalt/paseo/commit/07b997d79e0b50298a1dec0ee8952c971666ad9f))
* **ci:** read candidate target from supported release API ([2f8c4a1](https://github.com/iExalt/paseo/commit/2f8c4a1ca543ff0a8855ee4a020b2e0e82ef8c26))
* **ci:** reconcile every draft asset across candidate retries ([a63bfae](https://github.com/iExalt/paseo/commit/a63bfaed8e70b77d41c51579645ff0809e8cd108))
* **ci:** reject invalid root execution before issuing authority ([3ae0813](https://github.com/iExalt/paseo/commit/3ae08139ee6f3dbda495fabb08f39e389827f5d2))
* **ci:** reject preexisting candidate transport tags ([84886a0](https://github.com/iExalt/paseo/commit/84886a065dc2d2b2415d4516e43c9d4013b59875))
* **ci:** verify release proposals under rebase-only merge policy ([f8c8ef6](https://github.com/iExalt/paseo/commit/f8c8ef6256bcd179a9514c35bfd8a0f5d7a0c9ef))
* **plugins:** preserve API compatibility across fork version reset ([e674ae2](https://github.com/iExalt/paseo/commit/e674ae2f5bad8808eb4d77e5367e10a22319846a))
* **releases:** isolate fork tags from inherited upstream history ([1ddf306](https://github.com/iExalt/paseo/commit/1ddf306d401a217153d3c8aa21beca229d141650))
* **server:** cover new directories before enumerating their files ([f264f06](https://github.com/iExalt/paseo/commit/f264f064d8644be3b03a1236aeefa5feba44edfd))


### Performance Improvements

* **ci:** batch fresh lifecycle checks and reuse immutable authority ([a0d2a59](https://github.com/iExalt/paseo/commit/a0d2a598c9a508961117ff0ad2f9b24ce412a594))

## Fork changelog

This history belongs to the independent iExalt/paseo release lineage. Upstream
history remains in CHANGELOG.md.

## Unreleased

The first fork release targets 0.1.0. It requires manual migration from historical
`paseo-fork-*` builds. New clients use signed fork semver releases for upgrade
ordering; historical numeric release metadata is retained only for explicit local
recovery. No 0.1.0 release has been published yet.
