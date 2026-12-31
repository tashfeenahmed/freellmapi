<div align="center">

# FreeLLMAPI

**10,1 мільярда токенаў у месяц. 87 бясплатных LLM-правайдэраў. 1313 бясплатных мадэльных эндпоінтаў. Адзін OpenAI-сумяшчальны эндпоінт.**

Аб’ядноўвайце бясплатныя тарыфы дзясяткаў правайдэраў, а таксама ўласныя OpenAI-сумяшчальныя эндпоінты для чату, эмбедынгаў, відарысаў і аўдыя ў адным API па адрасе `/v1`. Ключы захоўваюцца ў зашыфраваным выглядзе. Маршрутызатар выбірае найлепшую даступную мадэль для кожнага запыту, пераключаецца на наступнага правайдэра, калі ў бягучага скончыўся ліміт, і ўлічвае выкарыстанне кожнага ключа, каб вы заставаліся ў межах усіх бясплатных лімітаў.

[![CI](https://github.com/tashfeenahmed/freellmapi/actions/workflows/ci.yml/badge.svg)](https://github.com/tashfeenahmed/freellmapi/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/tashfeenahmed/freellmapi?style=flat&logo=github&color=yellow)](https://github.com/tashfeenahmed/freellmapi/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](../../LICENSE)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#уклад-у-праект)
[![Docker image](https://img.shields.io/badge/ghcr.io-freellmapi-2496ED?logo=docker&logoColor=white)](https://github.com/tashfeenahmed/freellmapi/pkgs/container/freellmapi)
[![Ask DeepWiki](https://img.shields.io/badge/DeepWiki-Ask-blue)](https://deepwiki.com/tashfeenahmed/freellmapi)

**[freellmapi.co](https://freellmapi.co/?utm_source=github&utm_medium=readme&utm_campaign=repository&utm_content=readme_top)** · поўны каталог: 736 сямействаў мадэлей і 1313 бясплатных эндпоінтаў

[English](../../README.md) · [简体中文](README.zh-cn.md) · [العربية](README.ar.md) · [Português (Brasil)](README.pt-BR.md) · [Русский](README.ru.md) · [日本語](README.ja.md) · [Tiếng Việt](README.vi.md) · [Türkçe](README.tr.md) · [廣東話](README.zh-HK.md) · [한국어](README.ko.md) · [O'zbekcha](README.uz.md) · **Беларуская**

Беларускі пераклад можа абнаўляцца з затрымкай. Самую актуальную інфармацыю глядзіце ў англійскім [README](../../README.md).

<p align="center">
  <a href="https://github.com/tashfeenahmed/freellmapi/releases/latest"><img src="../../repo-assets/badges/macos.svg" height="48" alt="Download for macOS"></a>
  <a href="https://apps.microsoft.com/detail/9PBN6G8K2B7F"><img src="../../repo-assets/badges/microsoft-store.svg" height="48" alt="Get it from Microsoft Store"></a>
  <a href="https://github.com/tashfeenahmed/freellmapi/releases/latest"><img src="../../repo-assets/badges/windows.svg" height="48" alt="Download for Windows"></a>
  <a href="../en/install/01-install.md#docker-compose"><img src="../../repo-assets/badges/docker.svg" height="48" alt="Self-host with Docker"></a>
  <a href="https://play.google.com/store/apps/details?id=co.freellmapi.app"><img src="../../repo-assets/badges/play-store.svg" height="48" alt="Get it on Google Play"></a>
  <a href="https://apps.apple.com/app/id6804648934"><img src="../../repo-assets/badges/app-store.svg" height="48" alt="Download on the App Store"></a>
</p>


Ваш маршрутызатар сам абнаўляе каталог мадэлей з падпісанай стужкі: новыя бясплатныя мадэлі, змены квот і выпраўленні сумяшчальнасці з’яўляюцца без `git pull`. Бясплатныя ўсталёўкі атрымліваюць штомесячны зрэз, таму мадэль трапляе да іх праз 30 дзён пасля з’яўлення ў жывой стужцы; прэміум-маршрутызатары атрымліваюць яе ў той жа дзень.
**[Падключыцеся да жывой стужкі на freellmapi.co](https://freellmapi.co/?utm_source=github&utm_medium=readme&utm_campaign=premium&utm_content=readme_top#pricing)** ($19/год, адмяніць можна ў любы момант).

</div>

---

## Змест

- [Навошта гэта патрэбна](#навошта-гэта-патрэбна)
- [Падтрымліваемыя правайдэры](#падтрымліваемыя-правайдэры)
- [Сумяшчальныя CLI і кодзінг-агенты](#сумяшчальныя-cli-і-кодзінг-агенты)
- [Параўнанне з аналагамі](#параўнанне-з-аналагамі)
- [Магчымасці](#магчымасці)
- [Хуткі старт](#хуткі-старт)
- [Дэсктопная праграма](#дэсктопная-праграма)
- [Праца з OpenAI-сумяшчальнымі кліентамі](#праца-з-openai-сумяшчальнымі-кліентамі)
- [Мовы](#мовы)
- [Прэміум (жывы каталог)](#прэміум-жывы-каталог)
- [Выкарыстанне API](#выкарыстанне-api)
- [Скрыншоты](#скрыншоты)
- [Як гэта працуе](#як-гэта-працуе)
- [FAQ](#faq)
- [Абмежаванні](#абмежаванні)
- [Уклад у праект](#уклад-у-праект)
- [Адмова ад адказнасці](#адмова-ад-адказнасці)

**Кіраўніцтвы:** [Усталёўка і разгортванне](../en/install/01-install.md) · [Даведнік па API](../en/api/01-rest-api.md) · [Кліенты і кодзінг-агенты](../en/clients/01-agent-clients.md) · [Сцісканне промптаў](../en/compression/01-compression-pipeline.md) · [Архітэктура і ўнутраная будова](../en/architecture/00-high-level-index.md) · [Індэкс дакументацыі](../en/README.md) · [Даведнік кантрыбутара](../../CONTRIBUTING.md)

## Навошта гэта патрэбна

Сёння кожная сур’ёзная AI-лабараторыя прапануе бясплатны тарыф: некалькі мільёнаў токенаў у месяц, некалькі тысяч запытаў у дзень. Сам па сабе кожны тарыф — цацка. Але разам яны складаюцца прыкладна ў **10,1 мільярда токенаў у месяц** працоўнай магутнасці інферэнсу ў **736 сем’ях мадэлей / 1313 эндпоінтах правайдэраў** — ад малых і хуткіх да цалкам дастойных.

Праблема ў тым, што збіраць іх уручную цяжка: восемдзесят сем розных SDK, восемдзесят сем розных лімітаў, восемдзесят сем месцаў, дзе запыт можа не пройсці. FreeLLMAPI зводзіць усё гэта ў адзін OpenAI-сумяшчальны эндпоінт. Накіруйце любую OpenAI-бібліятэку на ваш лакальны сервер — і запыты празрыста маршрутызуюцца праз тых правайдэраў, для якіх вы дадалі ключы.

А бясплатныя тарыфы змяняюцца штотыдзень: правайдэры запускаюць мадэлі, здымаюць іх з падтрымкі і змяняюць квоты без папярэджання. FreeLLMAPI сочыць за ўсім гэтым за вас. Маршрутызатар сам цягне падпісаны каталог мадэлей з [freellmapi.co](https://freellmapi.co), таму ваша ўсталёўка не адстае без `git pull`. Як хутка яна не адстае — глядзіце ў раздзеле [Прэміум (жывы каталог)](#прэміум-жывы-каталог).

![Бясплатны тарыф у суме — ~10,1 млрд токенаў бясплатнага інферэнсу ў месяц у 87 правайдэраў](../../repo-assets/free-tier.png)

## Падтрымліваемыя правайдэры

<div align="center">
<table>
<tr>
<td align="center" width="150"><img src="../../repo-assets/providers/google.png" width="44" alt="Google"><br/><b>Google</b></td>
<td align="center" width="150"><picture><source media="(prefers-color-scheme: dark)" srcset="../../repo-assets/providers/groq-dark.png"><img src="../../repo-assets/providers/groq.png" width="44" alt="Groq"></picture><br/><b>Groq</b></td>
<td align="center" width="150"><img src="../../repo-assets/providers/cerebras.png" width="44" alt="Cerebras"><br/><b>Cerebras</b></td>
<td align="center" width="150"><picture><source media="(prefers-color-scheme: dark)" srcset="../../repo-assets/providers/opencode-dark.png"><img src="../../repo-assets/providers/opencode.png" width="44" alt="OpenCode Zen"></picture><br/><b>OpenCode Zen</b></td>
</tr>
<tr>
<td align="center"><img src="../../repo-assets/providers/mistral.png" width="44" alt="Mistral"><br/><b>Mistral</b></td>
<td align="center"><img src="../../repo-assets/providers/openrouter.png" width="44" alt="OpenRouter"><br/><b>OpenRouter</b></td>
<td align="center"><img src="../../repo-assets/providers/cloudflare.png" width="44" alt="Cloudflare"><br/><b>Cloudflare</b></td>
<td align="center"><img src="../../repo-assets/providers/cohere.png" width="44" alt="Cohere"><br/><b>Cohere</b></td>
</tr>
<tr>
<td align="center"><img src="../../repo-assets/providers/zhipu.png" width="44" alt="Z.ai (Zhipu)"><br/><b>Z.ai (Zhipu)</b></td>
<td align="center"><img src="../../repo-assets/providers/nvidia.png" width="44" alt="NVIDIA"><br/><b>NVIDIA</b></td>
<td align="center"><img src="../../repo-assets/providers/huggingface.png" width="44" alt="HuggingFace"><br/><b>HuggingFace</b></td>
</tr>
<tr>
<td align="center"><a href="https://modelscope.cn"><b>ModelScope</b><br/>Qwen3 · DeepSeek V4 · GLM-5 (needs Aliyun cn binding)</a></td>
</tr>
</table>

<i>… і яшчэ 75 бясплатных правайдэраў</i>

</div>

Таксама ёсць **ўласны** правайдэр: на старонцы Keys можна падключыць мадэлі для чату, эмбедынгаў, відарысаў або аўдыя з любога OpenAI-сумяшчальнага эндпоінта (llama.cpp, LM Studio, vLLM, лакальны Ollama або выдалены шлюз).

Поўны, заўсёды актуальны спіс — на **[freellmapi.co/models](https://freellmapi.co/models.html)** з лімітамі запытаў для кожнай мадэлі, кантэкстнымі вокнамі і бюджэтамі бясплатных токенаў. [@ignamiranda](https://github.com/ignamiranda) правёў аўдыт падтрымкі vision і выкліку інструментаў, а [@Zcross091](https://github.com/Zcross091) прапанаваў [трохстанавы экспарт каталога](https://github.com/tashfeenahmed/freellmapi/pull/2329).

## Сумяшчальныя CLI і кодзінг-агенты

<div align="center">
<table>
<tr>
<td align="center" width="150"><img src="../../repo-assets/agents/claude-code.png" width="44" alt="Claude Code"><br/><b>Claude Code</b></td>
<td align="center" width="150"><img src="../../repo-assets/agents/codex.png" width="44" alt="Codex CLI"><br/><b>Codex CLI</b></td>
<td align="center" width="150"><img src="../../repo-assets/agents/gemini-cli.png" width="44" alt="Gemini CLI"><br/><b>Gemini CLI</b></td>
<td align="center" width="150"><img src="../../repo-assets/agents/cursor.png" width="44" alt="Cursor"><br/><b>Cursor</b></td>
</tr>
<tr>
<td align="center"><img src="../../repo-assets/agents/cline.png" width="44" alt="Cline"><br/><b>Cline</b></td>
<td align="center"><img src="../../repo-assets/agents/roo-code.png" width="44" alt="Roo Code"><br/><b>Roo Code</b></td>
<td align="center"><img src="../../repo-assets/agents/opencode.png" width="44" alt="OpenCode"><br/><b>OpenCode</b></td>
<td align="center"><img src="../../repo-assets/agents/aider.png" width="44" alt="Aider"><br/><b>Aider</b></td>
</tr>
</table>

<i>… а таксама Continue, Goose, Qwen Code, Kilo Code, Crush, Zed, JetBrains AI, DeepSeek Harness, MiMo Code, AtomCode, OpenClaw, Hermes Agent, Pi, Reasonix, ZCode і любы кліент з падтрымкай OpenAI, Anthropic, Gemini або Ollama</i>

</div>

Большасць агентаў наладжваюцца адной камандай, якая чытае ваш жывы каталог, робіць рэзервовую копію існуючага канфігурацыйнага файла і зліваецца з ім:

```bash
npx freellmapi setup-claude --url http://localhost:3001 --api-key <unified-key>
```

**[Усе падтрымліваемыя агенты і каманды наладкі →](../en/clients/02-supported-agents.md)** · [Рэцэпты для асобных інструментаў, MCP-сервер і URL-токены →](../en/clients/01-agent-clients.md)

## Параўнанне з аналагамі

![Параўнанне магчымасцяў з OpenRouter, LiteLLM і Portkey](../../repo-assets/comparison.png)

Паводле публічнай дакументацыі, ліпень 2026 г. — выпраўленні вітаюцца.

## Магчымасці

![Агляд магчымасцяў](../../repo-assets/features.png)

- **Усе OpenAI-падобныя інтэрфейсы** — `/v1/chat/completions`, `/v1/responses` (патрэбны Codex CLI), `/v1/completions` (аўтадапаўненне ў рэдактары), `/v1/images/generations`, `/v1/videos/generations`, `/v1/audio/speech`, `/v1/audio/transcriptions`, `/v1/embeddings` і `/v1/models` — са streaming і без яго, з афіцыйных SDK або любога OpenAI-сумяшчальнага кліента. [Даведнік па API →](../en/api/01-rest-api.md)
- **Anthropic Messages API** — `/v1/messages` размаўляе на фармаце Anthropic праз той жа маршрутызатар, таму **Claude Code** і афіцыйныя SDK Anthropic працуюць з вашым бясплатным пулам. [Падрабязнасці →](../en/api/01-rest-api.md#anthropic--claude-clients) Назвы мадэлей Claude — гэта псеўданімы для маршрутызацыі, а не доказ таго, што адказ згенераваў Claude ад Anthropic. Па змаўчанні адказ піша бясплатная мадэль з вашага пула, пакуль вы не замацуеце сямейства за правайдэрам, які падае сапраўдную мадэль Claude. Поле `model` у адказе Anthropic паказвае мадэль, выбраную для паспяховага маршруту. Загаловак `X-Routed-Via` дадае пару правайдэр/мадэль. [@Claven07](https://github.com/Claven07) унёс [справаздачнасць аб абслугоўвальнай мадэлі](https://github.com/tashfeenahmed/freellmapi/pull/2320) пасля [паведамлення @hamzamas002022-wq](https://github.com/tashfeenahmed/freellmapi/issues/2257).
- **Натыўныя інтэрфейсы Gemini і Ollama** — Gemini CLI можа выкарыстоўваць `/v1beta` (`generateContent`, streaming, падлік токенаў, мадэлі), а эмуляцыя Ollama (уключаецца па жаданні) аддае NDJSON для chat/generate, tags, метаданых і эмбедынгаў для Zed, JetBrains і іншых кліентаў лакальных мадэлей.
- **Fusion (сінтэз некалькіх мадэлей)** — запытайце віртуальную мадэль `fusion`, і маршрутызатар паралельна адпраўляе ваш промпт панэлі розных бясплатных мадэлей, а мадэль-суддзя сінтэзуе адзіны адказ з чарнавікоў. [Падрабязнасці →](../en/api/01-rest-api.md#fusion-multi-model-synthesis)
- **Генерацыя відарысаў, відэа і маўлення** — `/v1/images/generations`, `/v1/videos/generations` і `/v1/audio/speech` маршрутызуюцца праз правайдэраў, якія падаюць медыямадэлі; відарысы і маўленне таксама прымаюць уласныя OpenAI-сумяшчальныя медыя-эндпоінты. Відэазадачы нармалізуюцца для сінхронных правайдэраў і правайдэраў з чаргой і вяртаюць гатовы MP4.
- **Выклік інструментаў і структураваныя адказы** — OpenAI-падобныя `tools` праходзяць праз правайдэраў туды і назад (выклікі інструментаў, вернутыя звычайным тэкстам, пераўтвараюцца ў сапраўдныя `tool_calls`), а таксама `response_format`, `seed`, `logprobs`, штрафы і астатнія параметры сэмплявання перадаюцца для кожнага правайдэра.
- **Разумная маршрутызацыя, сем стратэгій** — жывыя ацэнкі хуткасці, магчымасцяў і надзейнасці кожнай мадэлі ранжыруюць ваш ланцужок; аўтаматычны fallover паўтарае запыт на наступнай мадэлі пры 429/5xx з перыядамі астуджэння і ратацыяй ключоў. [Маршрутызацыя падрабязна →](../en/architecture/00-high-level-index.md#how-it-works)
- **Адзіныя мадэлі і прафілі** — адна і тая ж мадэль у некалькіх правайдэраў аб’ядноўваецца ў адзін запіс са строгім fallover усярэдзіне групы; менаваныя ланцужкі рэзервовых мадэлей (кодзінг-ланцужок, vision-ланцужок) пераключаюцца з дашборда або на ўзроўні запыту праз `auto:<profile>`, а ўласныя ланцужкі можна перайменаваць прама ў менеджары ланцужкоў.
- **Улік лімітаў для кожнага ключа** — лічыльнікі RPM/RPD/TPM/TPD для кожнай камбінацыі `(platform, model, key)`, якія вывучаюць ліміты, пра якія паведамляюць правайдэры, таму маршрутызацыя заўсёды застаецца ў межах усіх абмежаванняў.
- **Каталог мадэлей, што абнаўляецца сам** — маршрутызатар двойчы на дзень сінхранізуе падпісаны каталог з freellmapi.co: новыя мадэлі, змены квот і выпраўленні асаблівасцяў правайдэраў прыходзяць аўтаматычна. Бясплатныя ўсталёўкі сочаць за штомесячным зрэзам: кожная мадэль трапляе ў яго праз 30 дзён пасля з’яўлення ў жывой стужцы; прэміум-маршрутызатары атрымліваюць яе ў той жа дзень. [Прэміум →](#прэміум-жывы-каталог)
- **Ліпкія сесіі і перадача кантэксту** — размовы застаюцца на адной мадэлі 30 хвілін; неабавязковая кампактная нататка пры перадачы захоўвае сувязнасць размовы, калі пераключэнне ў сярэдзіне чату ўсё ж адбываецца. [Падрабязнасці →](../en/clients/01-agent-clients.md#context-handoff)
- **Сцісканне промптаў (па жаданні)** — агульны канвеер запытаў, які пры збоі прапускае запыт далей, умее дэдуплікаваць промпты, фільтраваць вывад інструментаў, сціскаць паўторныя JSON і абразаць састарэлы кантэкст перад пошукам у кэшы і маршрутызацыяй. [Падрабязнасці →](../en/compression/01-compression-pipeline.md)
- **Зашыфраваныя ключы, адзін токен вонкі** — ключы правайдэраў шыфруюцца AES-256-GCM у SQLite і расшыфроўваюцца ў памяці пры кожным запыце; вашы праграмы бачаць толькі адзін уніфікаваны bearer-токен `freellmapi-…`.
- **Адмінскі дашборд і аналітыка** — React-інтэрфейс для кіравання ключамі, змены парадку ланцужка, playground і аналітыкі p50/p95/TTFT за перыяды ад 24 гадзін да 90 дзён; доступ па лагіне, цёмная і светлая тэмы, [60 моў](#мовы).
- **MCP-сервер, гатовы да ChatGPT, і інтэрактыўная дакументацыя** — ChatGPT і іншыя MCP-кліенты праз `/mcp` могуць выклікаць інферэнс FreeLLMAPI, глядзець спіс даступных мадэлей, правяраць стан правайдэраў, выкарыстанне, кэш і метаданыя маршрутызацыі, а таксама кіраваць стратэгіяй маршрутызацыі; праглядальнік OpenAPI без залежнасцяў даступны па адрасе `/v1/docs`. [ChatGPT і кодзінг-агенты →](../en/clients/01-agent-clients.md#mcp-server)
- **Зручнасці для эксплуатацыі** — кэш адказаў (па жаданні), зашыфраваныя рэзервовыя копіі БД, перыядычныя праверкі стану ключоў, масавы імпарт/экспарт ключоў, дэкларатыўная канфігурацыя пры запуску. [Усталёўка і разгортванне →](../en/install/01-install.md)
- **Працуе ўсюды, дзе працуе Node 20+** — Windows, macOS, серверы Linux або невялікі ARM-кампутар (уключна з Raspberry Pi). ~40 МБ RSS у спакоі пад PM2 / systemd / любым наглядальнікам на ваш выбар.

Сфера ўжывання наўмысна вузкая — глядзіце, [што пакуль не падтрымліваецца](../en/architecture/00-high-level-index.md#not-yet-supported).

## Хуткі старт

**Адна каманда** (патрэбен Docker — стварае `~/freellmapi`, генеруе ключ шыфравання, цягне вобраз і запускае кантэйнер):

```bash
curl -fsSL https://freellmapi.co/install.sh | bash
```

Хочаце прачытаць, перш чым перадаваць у bash? [Скрыпт тут](https://freellmapi.co/install.sh). Паўторны запуск бяспечны: ваш `.env` (і ключ шыфравання) захоўваецца, а кантэйнер абнаўляецца да `:latest`.

Адкрыйце http://localhost:3001, дадайце ключы правайдэраў на старонцы **Keys**, паставьце **Fallback Chain** у патрэбным вам парадку і возьміце ваш уніфікаваны API-ключ у загалоўку старонкі **Keys**. Менавіта на гэты ключ вы накіроўваеце свой OpenAI SDK.

Першае наведванне стварае акаўнт дашборда. Стандартная ўсталёўка публікуе порт толькі на гэтай машыне (`127.0.0.1`), таму браўзер на гэтай машыне стварае акаўнт без кода. Калі порт адкрыты для вашай лакальнай сеткі (`HOST_BIND=0.0.0.0`), вы запускаеце звычайны `docker run` або перад серверам стаіць reverse proxy, форма просіць аднаразовы код наладкі. Сервер выводзіць яго ў свой лог пры запуску: прачытайце яго праз `docker compose logs freellmapi`. Ранейшая ўсталёўка захоўвае свой стары `docker-compose.yml` і просіць код, пакуль гэты файл не будзе абноўлены.

У Windows прасцей за ўсё ўсталяваць дэсктопную праграму з **[Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F)**: яна падпісана (таму Smart App Control дазваляе яе запуск) і абнаўляецца сама. Інсталятар `.exe` на [Releases](https://github.com/tashfeenahmed/freellmapi/releases/latest) — тая ж праграма, але без подпісу (гл. ніжэй). На Android глядзіце эксперыментальнае [кіраўніцтва па Termux](../en/install/02-android-termux.md).

Усё астатняе — Docker Compose, лакальная распрацоўка, дэкларатыўная канфігурацыя пры запуску, прадакшн-зборкі, доступ з лакальнай сеткі і рэзервовыя копіі — у **[docs/en/install/01-install.md](../en/install/01-install.md)**.

## Дэсктопная праграма

Натыўная праграма для радка меню жыве ў [`desktop/`](../../desktop): увесь маршрутызатар і дашборд працуюць лакальна з вашага трэя, а шклянае ўсплывальнае акно паказвае статыстыку запытаў у рэжыме рэальнага часу.

![Дэсктопная праграма FreeLLMAPI](../../repo-assets/desktop.png)

**[Спампаваць з Releases](https://github.com/tashfeenahmed/freellmapi/releases/latest)** — `.dmg` для macOS і інсталятар `.exe` для Windows прыкладаюцца да кожнага рэлізу. У Windows лепш выкарыстоўваць версію з **[Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F)**: яна падпісана, таму Smart App Control яе не блакуе, а Store сам трымае яе актуальнай. Ствараць акаўнт або пароль не трэба: адзінае, што патрэбна, — уніфікаваны API-ключ з усплывальнага акна ў трэі. Інструкцыя па зборцы з зыходнікаў і месцазнаходжанне вашых даных: [docs/en/install/01-install.md#desktop-app](../en/install/01-install.md#desktop-app).

**Windows без Store:** калі Store не ўсталёўвае праграму (напрыклад, «Something went wrong»), адкрыйце [апошні рэліз](https://github.com/tashfeenahmed/freellmapi/releases/latest) і спампуйце `FreeLLMAPI-Setup-<version>.exe` (інсталятар, абнаўляецца сам) або `FreeLLMAPI-<version>-win.zip` (партатыўная версія: распакуйце і запусціце `FreeLLMAPI.exe`). Абодва файлы без подпісу, таму Windows SmartScreen або Defender могуць папярэдзіць вас. Праверце SHA-256 хэш файла перад запускам або аднаўленнем: гл. [Папярэджанні бяспекі Windows і праверка спампоўкі](../en/install/04-windows-warnings.md). У Smart App Control няма выключэнняў для асобных праграм: калі ён іх блакуе, скарыстайцеся зборкай са Store або [Docker](../en/install/01-install.md#docker-compose).

Для macOS 12 Monterey і навейшых выберыце **arm64 (Apple Silicon)** або **x64 (Intel)**. Абедзве зборкі для Mac таксама даступныя ў выглядзе ZIP.

## Праца з OpenAI-сумяшчальнымі кліентамі

Працуе ўсё, што можа звяртацца да OpenAI-сумяшчальнага базавага URL: пазначце `http://localhost:3001/v1` і ўніфікаваны ключ з дашборда. Кожны генератар падтрымлівае `--dry-run`; `npx freellmapi launch` (Claude Code) і `launch-codex` (Codex) наогул не пакідаюць уліковыя даныя ў канфігурацыйных файлах. Маршрутызатар таксама працуе як MCP-сервер, які вашы агенты могуць даследаваць падчас сесіі.

**ChatGPT** падключаецца да таго ж лакальнага маршрутызатара праз прыватны Secure MCP Tunnel.
MCP-інструмент `ask_freellmapi` накіроўвае задачу, запытаную ChatGPT, праз `/v1/chat/completions`
і вяртае адказ разам з метаданымі аб абслугоўвальнай мадэлі, fallback, кэшы, выкананні і токенах.
Базавы URL і bearer-аўтэнтыфікацыя налады ў канфігурацыі tunnel-кліента; мадэль па змаўчанні
задаецца праз `MCP_INFERENCE_DEFAULT_MODEL` (`auto`, калі не зададзена). Ключ не павінен
трапляць ні ў Git, ні ў MCP URL. **[Наладка ChatGPT →](../en/clients/01-agent-clients.md#chatgpt-private-secure-mcp-tunnel)**

Ключамі правайдэраў можна кіраваць і з тэрмінала — з токенам сесіі дашборда (`FREELLMAPI_DASHBOARD_TOKEN` або `--token`): `npx freellmapi keys add|list|remove|test <platform>`, дзе `keys test` паўторна правярае захаваныя ключы. Глядзіце [cli/README.md](../../cli/README.md#provider-keys).

FreeLLMAPI па задуме працуе лакальна і разлічаны на аднаго карыстальніка. Ключы вашых правайдэраў застаюцца ў вашай базе SQLite ў зашыфраваным выглядзе, а запыты ідуць з вашай машыны непасрэдна да ўключаных вамі апстрым-правайдэраў.

## Мовы

Дашборд даступны на **60 мовах** (меню ў трэі дэсктопнай праграмы — на 6). Пры першай
загрузцы інтэрфейс сам вызначае мову вашага браўзера/сістэмы, а пераключыць яе можна ў
любы момант праз **⋯ → Settings**; выбар запамінаецца. Мовы з напрамкам справа налева
(العربية, עברית, فارسی, اردو) аўтаматычна люстэркава разварочваюць увесь макет, а загружаецца
толькі слоўнік актыўнай мовы — астатнія не расходуюць ваш трафік.

<img src="https://flagcdn.com/24x18/us.png" srcset="https://flagcdn.com/48x36/us.png 2x" width="24" height="18" alt="United States" title="United States"> <img src="https://flagcdn.com/24x18/cn.png" srcset="https://flagcdn.com/48x36/cn.png 2x" width="24" height="18" alt="China" title="China"> <img src="https://flagcdn.com/24x18/es.png" srcset="https://flagcdn.com/48x36/es.png 2x" width="24" height="18" alt="Spain" title="Spain"> <img src="https://flagcdn.com/24x18/fr.png" srcset="https://flagcdn.com/48x36/fr.png 2x" width="24" height="18" alt="France" title="France"> <img src="https://flagcdn.com/24x18/br.png" srcset="https://flagcdn.com/48x36/br.png 2x" width="24" height="18" alt="Brazil" title="Brazil"> <img src="https://flagcdn.com/24x18/it.png" srcset="https://flagcdn.com/48x36/it.png 2x" width="24" height="18" alt="Italy" title="Italy"> <img src="https://flagcdn.com/24x18/in.png" srcset="https://flagcdn.com/48x36/in.png 2x" width="24" height="18" alt="India" title="India"> <img src="https://flagcdn.com/24x18/sa.png" srcset="https://flagcdn.com/48x36/sa.png 2x" width="24" height="18" alt="Saudi Arabia" title="Saudi Arabia"> <img src="https://flagcdn.com/24x18/bd.png" srcset="https://flagcdn.com/48x36/bd.png 2x" width="24" height="18" alt="Bangladesh" title="Bangladesh"> <img src="https://flagcdn.com/24x18/ru.png" srcset="https://flagcdn.com/48x36/ru.png 2x" width="24" height="18" alt="Russia" title="Russia"> <img src="https://flagcdn.com/24x18/pk.png" srcset="https://flagcdn.com/48x36/pk.png 2x" width="24" height="18" alt="Pakistan" title="Pakistan"> <img src="https://flagcdn.com/24x18/id.png" srcset="https://flagcdn.com/48x36/id.png 2x" width="24" height="18" alt="Indonesia" title="Indonesia"> <img src="https://flagcdn.com/24x18/de.png" srcset="https://flagcdn.com/48x36/de.png 2x" width="24" height="18" alt="Germany" title="Germany"> <img src="https://flagcdn.com/24x18/jp.png" srcset="https://flagcdn.com/48x36/jp.png 2x" width="24" height="18" alt="Japan" title="Japan"> <img src="https://flagcdn.com/24x18/ke.png" srcset="https://flagcdn.com/48x36/ke.png 2x" width="24" height="18" alt="Kenya" title="Kenya"> <img src="https://flagcdn.com/24x18/tr.png" srcset="https://flagcdn.com/48x36/tr.png 2x" width="24" height="18" alt="Türkiye" title="Türkiye"> <img src="https://flagcdn.com/24x18/vn.png" srcset="https://flagcdn.com/48x36/vn.png 2x" width="24" height="18" alt="Vietnam" title="Vietnam"> <img src="https://flagcdn.com/24x18/kr.png" srcset="https://flagcdn.com/48x36/kr.png 2x" width="24" height="18" alt="South Korea" title="South Korea"> <img src="https://flagcdn.com/24x18/ir.png" srcset="https://flagcdn.com/48x36/ir.png 2x" width="24" height="18" alt="Iran" title="Iran"> <img src="https://flagcdn.com/24x18/th.png" srcset="https://flagcdn.com/48x36/th.png 2x" width="24" height="18" alt="Thailand" title="Thailand"> <img src="https://flagcdn.com/24x18/pl.png" srcset="https://flagcdn.com/48x36/pl.png 2x" width="24" height="18" alt="Poland" title="Poland"> <img src="https://flagcdn.com/24x18/ua.png" srcset="https://flagcdn.com/48x36/ua.png 2x" width="24" height="18" alt="Ukraine" title="Ukraine"> <img src="https://flagcdn.com/24x18/mm.png" srcset="https://flagcdn.com/48x36/mm.png 2x" width="24" height="18" alt="Myanmar" title="Myanmar"> <img src="https://flagcdn.com/24x18/ro.png" srcset="https://flagcdn.com/48x36/ro.png 2x" width="24" height="18" alt="Romania" title="Romania"> <img src="https://flagcdn.com/24x18/nl.png" srcset="https://flagcdn.com/48x36/nl.png 2x" width="24" height="18" alt="Netherlands" title="Netherlands"> <img src="https://flagcdn.com/24x18/my.png" srcset="https://flagcdn.com/48x36/my.png 2x" width="24" height="18" alt="Malaysia" title="Malaysia"> <img src="https://flagcdn.com/24x18/ph.png" srcset="https://flagcdn.com/48x36/ph.png 2x" width="24" height="18" alt="Philippines" title="Philippines"> <img src="https://flagcdn.com/24x18/ng.png" srcset="https://flagcdn.com/48x36/ng.png 2x" width="24" height="18" alt="Nigeria" title="Nigeria"> <img src="https://flagcdn.com/24x18/et.png" srcset="https://flagcdn.com/48x36/et.png 2x" width="24" height="18" alt="Ethiopia" title="Ethiopia"> <img src="https://flagcdn.com/24x18/uz.png" srcset="https://flagcdn.com/48x36/uz.png 2x" width="24" height="18" alt="Uzbekistan" title="Uzbekistan"> <img src="https://flagcdn.com/24x18/az.png" srcset="https://flagcdn.com/48x36/az.png 2x" width="24" height="18" alt="Azerbaijan" title="Azerbaijan"> <img src="https://flagcdn.com/24x18/lk.png" srcset="https://flagcdn.com/48x36/lk.png 2x" width="24" height="18" alt="Sri Lanka" title="Sri Lanka"> <img src="https://flagcdn.com/24x18/np.png" srcset="https://flagcdn.com/48x36/np.png 2x" width="24" height="18" alt="Nepal" title="Nepal"> <img src="https://flagcdn.com/24x18/kh.png" srcset="https://flagcdn.com/48x36/kh.png 2x" width="24" height="18" alt="Cambodia" title="Cambodia"> <img src="https://flagcdn.com/24x18/gr.png" srcset="https://flagcdn.com/48x36/gr.png 2x" width="24" height="18" alt="Greece" title="Greece"> <img src="https://flagcdn.com/24x18/cz.png" srcset="https://flagcdn.com/48x36/cz.png 2x" width="24" height="18" alt="Czechia" title="Czechia"> <img src="https://flagcdn.com/24x18/hu.png" srcset="https://flagcdn.com/48x36/hu.png 2x" width="24" height="18" alt="Hungary" title="Hungary"> <img src="https://flagcdn.com/24x18/se.png" srcset="https://flagcdn.com/48x36/se.png 2x" width="24" height="18" alt="Sweden" title="Sweden"> <img src="https://flagcdn.com/24x18/il.png" srcset="https://flagcdn.com/48x36/il.png 2x" width="24" height="18" alt="Israel" title="Israel"> <img src="https://flagcdn.com/24x18/dk.png" srcset="https://flagcdn.com/48x36/dk.png 2x" width="24" height="18" alt="Denmark" title="Denmark"> <img src="https://flagcdn.com/24x18/fi.png" srcset="https://flagcdn.com/48x36/fi.png 2x" width="24" height="18" alt="Finland" title="Finland"> <img src="https://flagcdn.com/24x18/no.png" srcset="https://flagcdn.com/48x36/no.png 2x" width="24" height="18" alt="Norway" title="Norway"> <img src="https://flagcdn.com/24x18/sk.png" srcset="https://flagcdn.com/48x36/sk.png 2x" width="24" height="18" alt="Slovakia" title="Slovakia"> <img src="https://flagcdn.com/24x18/bg.png" srcset="https://flagcdn.com/48x36/bg.png 2x" width="24" height="18" alt="Bulgaria" title="Bulgaria"> <img src="https://flagcdn.com/24x18/hr.png" srcset="https://flagcdn.com/48x36/hr.png 2x" width="24" height="18" alt="Croatia" title="Croatia"> <img src="https://flagcdn.com/24x18/rs.png" srcset="https://flagcdn.com/48x36/rs.png 2x" width="24" height="18" alt="Serbia" title="Serbia"> <img src="https://flagcdn.com/24x18/lt.png" srcset="https://flagcdn.com/48x36/lt.png 2x" width="24" height="18" alt="Lithuania" title="Lithuania"> <img src="https://flagcdn.com/24x18/tw.png" srcset="https://flagcdn.com/48x36/tw.png 2x" width="24" height="18" alt="Taiwan" title="Taiwan"> <img src="https://flagcdn.com/24x18/pt.png" srcset="https://flagcdn.com/48x36/pt.png 2x" width="24" height="18" alt="Portugal" title="Portugal"> <img src="https://flagcdn.com/24x18/ge.png" srcset="https://flagcdn.com/48x36/ge.png 2x" width="24" height="18" alt="Georgia" title="Georgia">

Поўны спіс лакалей знаходзіцца ў
[`client/src/i18n/locale-config.ts`](../../client/src/i18n/locale-config.ts).

Першапачатковыя шэсць лакалей правераны людзьмі; навейшыя перакладзены машынай
і паляпшаюцца, калі носьбіты мовы дасылаюць выпраўленні — PR з адным радком
з’яўляецца выдатным першым укладам.

Пераклады знаходзяцца ў [`client/src/i18n/locales/`](../../client/src/i18n/locales) у выглядзе
плоскіх JSON-файлаў. Каб выправіць радок, адрэдагуйце значэнне ў JSON-файле лакалі. Каб
дадаць мову, скапіруйце `en.json`, перакладзіце значэнні і зарэгіструйце лакаль у
`client/src/i18n/locale-config.ts` (і ў `desktop/src/i18n.ts` для радкоў трэя); `npm test`
правярае кожную лакаль на адпаведнасць ключоў і плэйсхолдараў — PR вітаюцца.

## Прэміум (жывы каталог)

Маршрутызатар сам падтрымлівае каталог мадэлей актуальным: двойчы на дзень ён цягне
падпісаны каталог з [freellmapi.co](https://freellmapi.co) і прымяняе новыя мадэлі,
змены квот і выпраўленні асаблівасцяў правайдэраў да вашай лакальнай БД. Вашы ўласныя
выбары ўключэння/выключэння і ўласныя правайдэры ніколі не чапаюцца, а кожная
загрузка правяраецца па замацаваным ключы Ed25519, перш чым будзе прынята.

Зараз каталог ахоплівае **87 правайдэраў**, **736 сем’яў мадэлей**, **1313
бясплатных эндпоінтаў правайдэр/мадэль** (1137 для чату, 29 для відарысаў, 41 для аўдыя, 68 эмбедынгаў,
19 транскрыпцый, 6 відэа, 13 decision) і прыкладна **10,1 мільярда токенаў у
месяц** пералічанай бясплатнай магутнасці. Праглядзіце ўвесь набор на
**[freellmapi.co/models](https://freellmapi.co/models.html)**.

Бясплатныя ўсталёўкі цягнуць той жа падпісаны каталог, але са штомесячнага зрэзу: мадэль
трапляе ў яго праз 30 дзён пасля з’яўлення ў жывой стужцы, таму бясплатная зборка
зараз адстае прыкладна на 303 мадэлі. Нічога не заканчваецца і нічога не абмяжоўваецца —
проста прыходзіць пазней.

Прэміум падтрымлівае гэты падпісаны каталог жывым на кожным вашым маршрутызатары. Калі правайдэр
запускае моцную бясплатную мадэль, ціха зніжае квоту або ламае фармат абмену, маршрутызатары
з жывой стужкай атрымліваюць абнаўленне ў той жа дзень, калі мы яго выпускаем.

**[Падключыцеся да жывой стужкі на freellmapi.co →](https://freellmapi.co/?utm_source=github&utm_medium=readme&utm_campaign=premium&utm_content=readme_bottom#pricing)**

- $19/год або $49 аднаразова, пажыццёва. Аплата праз Stripe; адмяніць можна ў любы момант самастойна.
- Адзін ключ `fla_` пакрывае кожны ваш маршрутызатар: дэсктоп, хатнюю лабараторыю, Raspberry Pi.
- Актывуйце ў дашбордзе ў раздзеле **Premium**; адмяняйце або кіруйце аплатай
  самастойна на [freellmapi.co/manage](https://freellmapi.co/manage).
- Сам маршрутызатар застаецца пад ліцэнзіяй MIT і цалкам бясплатным назаўсёды. Прэміум — гэта толькі
  жывая стужка, і менавіта яна фінансуе штодзённае тэсціраванне мадэлей і суправаджэнне каталога,
  дзякуючы чаму каталог застаецца працоўным.

Сервер каталога ніколі не бачыць вашы промпты, адказы або ключы правайдэраў — маршрутызатар
у любым выпадку застаецца цалкам самастойна размешчаным.

## Выкарыстанне API

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3001/v1",
    api_key="freellmapi-your-unified-key",
)

response = client.chat.completions.with_raw_response.create(
    model="auto",  # let the router pick; or "auto:fast", "auto:smart", a profile, or a model id
    messages=[{"role": "user", "content": "Summarise the fall of Rome in one sentence."}],
)
completion = response.parse()
print(completion.choices[0].message.content)
print("Routed via:", response.headers.get("x-routed-via"))
```

Streaming, стратэгіі маршрутызацыі `auto:*`, выклік інструментаў, увод відарысаў, Google Search grounding ад Gemini, эмбедынгі і інтэрфейс Anthropic Messages — з прыкладамі на curl і Python для кожнага — усё гэта ў **[docs/en/api/01-rest-api.md](../en/api/01-rest-api.md)**. Кожны адказ змяшчае загаловак `X-Routed-Via: <platform>/<model>`, каб вы бачылі, які правайдэр сапраўды яго абслужыў. [@Zcross091](https://github.com/Zcross091) унёс [выпраўленне follow-up для 1min.ai](https://github.com/tashfeenahmed/freellmapi/pull/2330), пра якое паведаміў [@missh4undler](https://github.com/tashfeenahmed/freellmapi/issues/2315).

## Скрыншоты

### Models

Выберыце стратэгію маршрутызацыі і глядзіце, як штомесячны бюджэт токенаў запаўняецца па ўсім парку правайдэраў. Кожная мадэль паказвае жывыя ацэнкі надзейнасці, хуткасці і інтэлекту — парадак ніжэй і ёсць тое, як запыты маршрутызуюцца прама зараз.

![Старонка Models](../../repo-assets/models.png)

### Keys

Кіруйце ўліковымі данымі правайдэраў і бярыце ўніфікаваны API-ключ, з якім падключаюцца вашы праграмы. Каля кожнага ключа паказаны індыкатар стану і час апошняй праверкі.

![Старонка Keys](../../repo-assets/keys.png)

### Playground

Адпраўце chat completion праз маршрутызатар і паглядзіце, які правайдэр яго абслужыў: ID мадэлі і затрымка выводзяцца прама пад паведамленнем. Далучайце файлы кнопкай, перацягваннем або ўстаўкай: відарысы (PNG/JPEG/WebP/GIF) памяншаюцца ў браўзеры і адпраўляюцца як image-часткі кантэнту ў мадэль з падтрымкай vision, а тэкставыя файлы (TXT/MD/CSV/JSON/LOG) уключаюцца ў промпт як блокі кода.

![Старонка Playground](../../repo-assets/playground.png)

### Analytics

Аб’ём запытаў, працэнт поспеху, токены на ўваходзе і выхадзе, сярэдняя затрымка і разбіўка па правайдэрах за перыяды 24 г / 7 дзён / 30 дзён / 90 дзён.

![Старонка Analytics](../../repo-assets/analytics.png)

## Як гэта працуе

![Адзін запыт на ўваходзе — найлепшая бясплатная мадэль на выхадзе: ланцужок fallback з жывымі ацэнкамі, перыядамі астуджэння і ўлікам квот](../../repo-assets/router-flow.png)

Адзін запыт на ўваходзе — найлепшая бясплатная мадэль на выхадзе: маршрутызатар выбірае мадэль з найвышэйшым прыярытэтам, у якой ёсць спраўны ключ і не перавышаны ніводзін ліміт, расшыфроўвае ключ у памяці і выклікае правайдэра — а пры 429/5xx астуджае гэты ключ і паўтарае запыт на наступнай мадэлі ў вашым ланцужку. Агляд кампанентаў, унутраная будова маршрутызацыі і эксплуатацыйныя падрабязнасці — у **[docs/en/architecture/00-high-level-index.md](../en/architecture/00-high-level-index.md)**. [@rome-xi](https://github.com/rome-xi) выправіў [астуджэнне паміж мадэлямі](https://github.com/tashfeenahmed/freellmapi/pull/2310) пасля [паведамлення @gladorya](https://github.com/tashfeenahmed/freellmapi/issues/2309).

## FAQ

**Ці патрэбен пароль?** Для дэсктопнай праграмы — не: дашборд уваходзіць сам праз схаваны лакальны акаўнт, таму нічога наладжваць і нічога забываць не трэба. Адкрыйце яго праз значок у трэі → **Open Dashboard** або ў любым браўзеры на тым жа кампутары (напрыклад, http://127.0.0.1:31415); абодва спосабы ўваходзяць самі. Іншая прылада, якая звяртаецца да праграмы праз доступ з лакальнай сеткі, усё роўна бачыць форму ўваходу. У серверных усталёўках (Docker, адна каманда, `npm run dev`) ёсць акаўнт з email і паролем.

**Я забыў пароль на серверной усталёўцы.** Націсніце **Forgot password?** на старонцы ўваходу. Спасылку няма куды адпраўляць — email не выкарыстоўваецца, таму аднаразовы код выводзіцца ў лог сервера: прачытайце яго праз `docker compose logs -f freellmapi` (або ў тэрмінале, дзе запушчаны сервер, або ў лог-файле дэсктопнай праграмы) і ўвядзіце ў форме скіду. Код дзейнічае 15 хвілін.

**Дзе логі?** У логу кантэйнера для Docker, у тэрмінале пры запуску з зыходнікаў і ў `<data dir>/logs/freeapi.log` для дэсктопнай праграмы — яны даступныя праз пункт меню ў трэі **Open Logs Folder**.

**Як выдаліць праграму?** Выдаліце праграму (Trash у macOS, *Settings → Apps* у Windows, `docker compose down -v` для Docker), потым выдаліце каталог з данымі: `%APPDATA%\FreeLLMAPI\`, `~/Library/Application Support/FreeLLMAPI/` або `~/.config/FreeLLMAPI/`. Выдаленне праграмы ніколі не чапае гэту тэчку само.

Падрабязнейшыя адказы для кожнага спосабу ўсталёўкі: **[docs/en/install/01-install.md#faq-passwords-logs-uninstall](../en/install/01-install.md#faq-passwords-logs-uninstall)**.

## Абмежаванні

У аб’яднання бясплатных тарыфаў ёсць рэальныя кампрамісы: няма фронтырных мадэлей, затрымка зменлівая, SLA няма — а эфектыўны інтэлект эндпоінта падае ў другой палове дня, калі найлепшыя мадэлі вычэрпваюць свае дзённыя ліміты, і аднаўляецца пасля іх скіду. Большасць дзённых лічыльнікаў выкарыстоўваюць слізгальныя 24 гадзіны, Google скідае ліміты апоўначы па ціхаакіянскім часе, а мадэль, адключаная праз відавочную памылку дзённай квоты, вяртаецца ў наступную поўнач UTC або калі скончыцца Retry-After правайдэра. Прачытайце сумленны спіс у **[docs/en/architecture/00-high-level-index.md#limitations](../en/architecture/00-high-level-index.md#limitations)**, перш чым будаваць на гэтым што-небудзь сур’ёзнае.

## Уклад у праект

Кантрыбутарам мы вельмі рады! Глядзіце [CONTRIBUTING.md](../../CONTRIBUTING.md): там працэс распрацоўкі, патрабаванні да PR і палітыка адносна ўкладаў з дапамогай AI/LLM (коратка: вітаюцца, патрабаванні да якасці такія ж, як да любога іншага PR). Добрыя першыя PR:

- **Дадаць правайдэра** — скапіруйце `server/src/providers/openai-compat.ts` як шаблон, падключыце яго ў `server/src/providers/index.ts`, запоўніце яго мадэлі ў новай міграцыі ў `server/src/db/migrations/`, дадайце тэст у `server/src/__tests__/providers/`.
- **Дадаць эндпоінт** — іншыя OpenAI-сумяшчальныя інтэрфейсы (напрыклад, `/v1/realtime`). Базавы клас правайдэра можа атрымаць новыя метады; адаптары заяўляюць, якія з іх яны падтрымліваюць.
- **Палепшыць маршрутызатар** — маршрутызацыя з улікам кошту (кампрамісы «найтаннейшы з надзейных і хуткіх»), лепшы прыярытэт з улікам затрымкі, рэгіянальнае замацаванне.
- **Дапрацаваць дашборд** — графікі на старонцы Analytics, зручнасць ратацыі ключоў, пакетны імпарт ключоў з `.env`.
- **Дакументацыя** — больш прыкладаў, фрагменты для бібліятэк на Go/Rust і г. д., рэцэпт разгортвання для Docker або Fly.

`npm install && npm run dev` падымае сервер на :3001 і дашборд на :5173, абодва з HMR. Для паўтаральнай наладкі скарыстайцеся `./scripts/dev-bootstrap.sh` у Bash або `.\scripts\dev-bootstrap.ps1` у PowerShell; кожны з іх захоўвае існуючы `.env`. PR павінен уключаць тэст, не ламаць існуючы набор тэстаў (`npm test`) і адпавядаць стандартным наладам tsconfig, якія ўжо ёсць у рэпазіторыі. Працэс міграцый базы даных і поўны працэс кантрыбутара апісаны ў [CONTRIBUTING.md](../../CONTRIBUTING.md).

### Кантрыбутары

[@jcole666](https://github.com/jcole666) унёс [праверку ключоў Brave Search](https://github.com/tashfeenahmed/freellmapi/pull/2331) пасля таго, як [@gladorya праверыў чатыры тарыфныя планы Brave](https://github.com/tashfeenahmed/freellmapi/issues/2324).

<a href="https://github.com/moaaz12-web"><img src="https://images.weserv.nl/?url=github.com/moaaz12-web.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@moaaz12-web" /></a>
<a href="https://github.com/AdityaxDeore"><img src="https://images.weserv.nl/?url=github.com/AdityaxDeore.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@AdityaxDeore" /></a>
<a href="https://github.com/lukasulc"><img src="https://images.weserv.nl/?url=github.com/lukasulc.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@lukasulc" /></a>
<a href="https://github.com/VinhPhamAI"><img src="https://images.weserv.nl/?url=github.com/VinhPhamAI.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@VinhPhamAI" /></a>
<a href="https://github.com/deadc"><img src="https://images.weserv.nl/?url=github.com/deadc.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@deadc" /></a>
<a href="https://github.com/zhangyu1324"><img src="https://images.weserv.nl/?url=github.com/zhangyu1324.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@zhangyu1324" /></a>
<a href="https://github.com/kentpan"><img src="https://images.weserv.nl/?url=github.com/kentpan.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kentpan" /></a>
<a href="https://github.com/stephenzwj"><img src="https://images.weserv.nl/?url=github.com/stephenzwj.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@stephenzwj" /></a>
<a href="https://github.com/chongjiazhen"><img src="https://images.weserv.nl/?url=github.com/chongjiazhen.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@chongjiazhen" /></a>
<a href="https://github.com/vjsai"><img src="https://images.weserv.nl/?url=github.com/vjsai.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@vjsai" /></a>
<a href="https://github.com/long2ice"><img src="https://images.weserv.nl/?url=github.com/long2ice.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@long2ice" /></a>
<a href="https://github.com/sadesguy"><img src="https://images.weserv.nl/?url=github.com/sadesguy.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@sadesguy" /></a>
<a href="https://github.com/hodlmybeer69-bit"><img src="https://images.weserv.nl/?url=github.com/hodlmybeer69-bit.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@hodlmybeer69-bit" /></a>
<a href="https://github.com/phoenixikkifullstack"><img src="https://images.weserv.nl/?url=github.com/phoenixikkifullstack.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@phoenixikkifullstack" /></a>
<a href="https://github.com/jtbrennan-git"><img src="https://images.weserv.nl/?url=github.com/jtbrennan-git.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jtbrennan-git" /></a>
<a href="https://github.com/praveenkumarpranjal"><img src="https://images.weserv.nl/?url=github.com/praveenkumarpranjal.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@praveenkumarpranjal" /></a>
<a href="https://github.com/nordbyte"><img src="https://images.weserv.nl/?url=github.com/nordbyte.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@nordbyte" /></a>
<a href="https://github.com/mybropro"><img src="https://images.weserv.nl/?url=github.com/mybropro.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@mybropro" /></a>
<a href="https://github.com/danscMax"><img src="https://images.weserv.nl/?url=github.com/danscMax.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@danscMax" /></a>
<a href="https://github.com/jhash"><img src="https://images.weserv.nl/?url=github.com/jhash.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jhash" /></a>
<a href="https://github.com/JammyJames1234"><img src="https://images.weserv.nl/?url=github.com/JammyJames1234.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@JammyJames1234" /></a>
<a href="https://github.com/coffcoe"><img src="https://images.weserv.nl/?url=github.com/coffcoe.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@coffcoe" /></a>
<a href="https://github.com/Sumit4codes"><img src="https://images.weserv.nl/?url=github.com/Sumit4codes.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Sumit4codes" /></a>
<a href="https://github.com/meliani"><img src="https://images.weserv.nl/?url=github.com/meliani.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@meliani" /></a>
<a href="https://github.com/thedavidweng"><img src="https://images.weserv.nl/?url=github.com/thedavidweng.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@thedavidweng" /></a>
<a href="https://github.com/bharvey42"><img src="https://images.weserv.nl/?url=github.com/bharvey42.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@bharvey42" /></a>
<a href="https://github.com/yuvrxj-afk"><img src="https://images.weserv.nl/?url=github.com/yuvrxj-afk.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@yuvrxj-afk" /></a>
<a href="https://github.com/v0rtex1223"><img src="https://images.weserv.nl/?url=github.com/v0rtex1223.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@v0rtex1223" /></a>
<a href="https://github.com/nicyoong"><img src="https://images.weserv.nl/?url=github.com/nicyoong.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@nicyoong" /></a>
<a href="https://github.com/Aldo-f"><img src="https://images.weserv.nl/?url=github.com/Aldo-f.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Aldo-f" /></a>
<a href="https://github.com/Tazrif-Raim"><img src="https://images.weserv.nl/?url=github.com/Tazrif-Raim.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Tazrif-Raim" /></a>
<a href="https://github.com/m1nuzz"><img src="https://images.weserv.nl/?url=github.com/m1nuzz.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@m1nuzz" /></a>
<a href="https://github.com/suantea"><img src="https://images.weserv.nl/?url=github.com/suantea.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@suantea" /></a>
<a href="https://github.com/OhOkThisIsFine"><img src="https://images.weserv.nl/?url=github.com/OhOkThisIsFine.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@OhOkThisIsFine" /></a>
<a href="https://github.com/LoneRifle"><img src="https://images.weserv.nl/?url=github.com/LoneRifle.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@LoneRifle" /></a>
<a href="https://github.com/ita333"><img src="https://images.weserv.nl/?url=github.com/ita333.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ita333" /></a>
<a href="https://github.com/barbotkonv"><img src="https://images.weserv.nl/?url=github.com/barbotkonv.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@barbotkonv" /></a>
<a href="https://github.com/Naster17"><img src="https://images.weserv.nl/?url=github.com/Naster17.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Naster17" /></a>
<a href="https://github.com/StealthTensor"><img src="https://images.weserv.nl/?url=github.com/StealthTensor.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@StealthTensor" /></a>
<a href="https://github.com/EmranAhmed"><img src="https://images.weserv.nl/?url=github.com/EmranAhmed.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@EmranAhmed" /></a>
<a href="https://github.com/itsfuad"><img src="https://images.weserv.nl/?url=github.com/itsfuad.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@itsfuad" /></a>
<a href="https://github.com/RobinHoodO"><img src="https://images.weserv.nl/?url=github.com/RobinHoodO.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@RobinHoodO" /></a>
<a href="https://github.com/hmm183"><img src="https://images.weserv.nl/?url=github.com/hmm183.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@hmm183" /></a>
<a href="https://github.com/duemilionidieuro-bot"><img src="https://images.weserv.nl/?url=github.com/duemilionidieuro-bot.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@duemilionidieuro-bot" /></a>
<a href="https://github.com/cagedbird043"><img src="https://images.weserv.nl/?url=github.com/cagedbird043.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@cagedbird043" /></a>
<a href="https://github.com/jasnoorgill"><img src="https://images.weserv.nl/?url=github.com/jasnoorgill.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jasnoorgill" /></a>
<a href="https://github.com/Joey9024"><img src="https://images.weserv.nl/?url=github.com/Joey9024.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Joey9024" /></a>
<a href="https://github.com/AskingConical"><img src="https://images.weserv.nl/?url=github.com/AskingConical.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@AskingConical" /></a>
<a href="https://github.com/ProAlit"><img src="https://images.weserv.nl/?url=github.com/ProAlit.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ProAlit" /></a>
<a href="https://github.com/hjhhoni"><img src="https://images.weserv.nl/?url=github.com/hjhhoni.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@hjhhoni" /></a>
<a href="https://github.com/immanuelsavio"><img src="https://images.weserv.nl/?url=github.com/immanuelsavio.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@immanuelsavio" /></a>
<a href="https://github.com/Slyker"><img src="https://images.weserv.nl/?url=github.com/Slyker.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Slyker" /></a>
<a href="https://github.com/wells1013"><img src="https://images.weserv.nl/?url=github.com/wells1013.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@wells1013" /></a>
<a href="https://github.com/evgkrsk"><img src="https://images.weserv.nl/?url=github.com/evgkrsk.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@evgkrsk" /></a>
<a href="https://github.com/aaronjmars"><img src="https://images.weserv.nl/?url=github.com/aaronjmars.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@aaronjmars" /></a>
<a href="https://github.com/Robs87"><img src="https://images.weserv.nl/?url=github.com/Robs87.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Robs87" /></a>
<a href="https://github.com/dashitongzhi"><img src="https://images.weserv.nl/?url=github.com/dashitongzhi.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@dashitongzhi" /></a>
<a href="https://github.com/QingJ01"><img src="https://images.weserv.nl/?url=github.com/QingJ01.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@QingJ01" /></a>
<a href="https://github.com/3215"><img src="https://images.weserv.nl/?url=github.com/3215.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@3215" /></a>
<a href="https://github.com/saifulaiub123"><img src="https://images.weserv.nl/?url=github.com/saifulaiub123.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@saifulaiub123" /></a>
<a href="https://github.com/PietFourie"><img src="https://images.weserv.nl/?url=github.com/PietFourie.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@PietFourie" /></a>
<a href="https://github.com/mhmdkrmabd"><img src="https://images.weserv.nl/?url=github.com/mhmdkrmabd.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@mhmdkrmabd" /></a>
<a href="https://github.com/DemeulemeesterxMaxime"><img src="https://images.weserv.nl/?url=github.com/DemeulemeesterxMaxime.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@DemeulemeesterxMaxime" /></a>
<a href="https://github.com/HoodBlah"><img src="https://images.weserv.nl/?url=github.com/HoodBlah.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@HoodBlah" /></a>
<a href="https://github.com/SeanPedersen"><img src="https://images.weserv.nl/?url=github.com/SeanPedersen.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@SeanPedersen" /></a>
<a href="https://github.com/andersmmg"><img src="https://images.weserv.nl/?url=github.com/andersmmg.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@andersmmg" /></a>
<a href="https://github.com/chirag127"><img src="https://images.weserv.nl/?url=github.com/chirag127.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@chirag127" /></a>
<a href="https://github.com/allababbot"><img src="https://images.weserv.nl/?url=github.com/allababbot.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@allababbot" /></a>
<a href="https://github.com/johan-droid"><img src="https://images.weserv.nl/?url=github.com/johan-droid.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@johan-droid" /></a>
<a href="https://github.com/redenfire"><img src="https://images.weserv.nl/?url=github.com/redenfire.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@redenfire" /></a>
<a href="https://github.com/itzpingcat"><img src="https://images.weserv.nl/?url=github.com/itzpingcat.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@itzpingcat" /></a>
<a href="https://github.com/kairwang01"><img src="https://images.weserv.nl/?url=github.com/kairwang01.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kairwang01" /></a>
<a href="https://github.com/gongjurenzhangwei"><img src="https://images.weserv.nl/?url=github.com/gongjurenzhangwei.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@gongjurenzhangwei" /></a>
<a href="https://github.com/jsonring"><img src="https://images.weserv.nl/?url=github.com/jsonring.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jsonring" /></a>
<a href="https://github.com/1029734570"><img src="https://images.weserv.nl/?url=github.com/1029734570.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@1029734570" /></a>
<a href="https://github.com/86TheCactus"><img src="https://images.weserv.nl/?url=github.com/86TheCactus.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@86TheCactus" /></a>
<a href="https://github.com/AmiroKD"><img src="https://images.weserv.nl/?url=github.com/AmiroKD.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@AmiroKD" /></a>
<a href="https://github.com/ecryptomillionaire-dev"><img src="https://images.weserv.nl/?url=github.com/ecryptomillionaire-dev.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ecryptomillionaire-dev" /></a>
<a href="https://github.com/4riful"><img src="https://images.weserv.nl/?url=github.com/4riful.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@4riful" /></a>
<a href="https://github.com/fix2015"><img src="https://images.weserv.nl/?url=github.com/fix2015.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@fix2015" /></a>
<a href="https://github.com/iisyw"><img src="https://images.weserv.nl/?url=github.com/iisyw.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@iisyw" /></a>
<a href="https://github.com/xsfhacg"><img src="https://images.weserv.nl/?url=github.com/xsfhacg.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@xsfhacg" /></a>
<a href="https://github.com/noobix"><img src="https://images.weserv.nl/?url=github.com/noobix.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@noobix" /></a>
<a href="https://github.com/nandukmelath"><img src="https://images.weserv.nl/?url=github.com/nandukmelath.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@nandukmelath" /></a>
<a href="https://github.com/NirvanaCh7"><img src="https://images.weserv.nl/?url=github.com/NirvanaCh7.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@NirvanaCh7" /></a>
<a href="https://github.com/Mohamed3nan"><img src="https://images.weserv.nl/?url=github.com/Mohamed3nan.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Mohamed3nan" /></a>
<a href="https://github.com/Arman-Espiar"><img src="https://images.weserv.nl/?url=github.com/Arman-Espiar.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Arman-Espiar" /></a>
<a href="https://github.com/MetaMysteries8"><img src="https://images.weserv.nl/?url=github.com/MetaMysteries8.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@MetaMysteries8" /></a>
<a href="https://github.com/lujun880726"><img src="https://images.weserv.nl/?url=github.com/lujun880726.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@lujun880726" /></a>
<a href="https://github.com/qq97693453"><img src="https://images.weserv.nl/?url=github.com/qq97693453.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@qq97693453" /></a>
<a href="https://github.com/emv33"><img src="https://images.weserv.nl/?url=github.com/emv33.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@emv33" /></a>
<a href="https://github.com/ousamabenyounes"><img src="https://images.weserv.nl/?url=github.com/ousamabenyounes.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ousamabenyounes" /></a>
<a href="https://github.com/yfdyh000"><img src="https://images.weserv.nl/?url=github.com/yfdyh000.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@yfdyh000" /></a>
<a href="https://github.com/s-uryansh"><img src="https://images.weserv.nl/?url=github.com/s-uryansh.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@s-uryansh" /></a>
<a href="https://github.com/arsalanyavari"><img src="https://images.weserv.nl/?url=github.com/arsalanyavari.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@arsalanyavari" /></a>
<a href="https://github.com/RoboMWM"><img src="https://images.weserv.nl/?url=github.com/RoboMWM.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@RoboMWM" /></a>
<a href="https://github.com/gaurang-py"><img src="https://images.weserv.nl/?url=github.com/gaurang-py.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@gaurang-py" /></a>
<a href="https://github.com/ddy4633"><img src="https://images.weserv.nl/?url=github.com/ddy4633.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ddy4633" /></a>
<a href="https://github.com/UrbsKali"><img src="https://images.weserv.nl/?url=github.com/UrbsKali.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@UrbsKali" /></a>
<a href="https://github.com/hb-0"><img src="https://images.weserv.nl/?url=github.com/hb-0.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@hb-0" /></a>
<a href="https://github.com/xyblue135"><img src="https://images.weserv.nl/?url=github.com/xyblue135.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@xyblue135" /></a>
<a href="https://github.com/Icesenator"><img src="https://images.weserv.nl/?url=github.com/Icesenator.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Icesenator" /></a>
<a href="https://github.com/ZER0-auto"><img src="https://images.weserv.nl/?url=github.com/ZER0-auto.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ZER0-auto" /></a>
<a href="https://github.com/tashdroid"><img src="https://images.weserv.nl/?url=github.com/tashdroid.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@tashdroid" /></a>
<a href="https://github.com/Patrickleondev"><img src="https://images.weserv.nl/?url=github.com/Patrickleondev.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Patrickleondev" /></a>
<a href="https://github.com/hiiamwaffledev"><img src="https://images.weserv.nl/?url=github.com/hiiamwaffledev.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@hiiamwaffledev" /></a>
<a href="https://github.com/w0fv1"><img src="https://images.weserv.nl/?url=github.com/w0fv1.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@w0fv1" /></a>
<a href="https://github.com/oppih"><img src="https://images.weserv.nl/?url=github.com/oppih.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@oppih" /></a>
<a href="https://github.com/n3dhir"><img src="https://images.weserv.nl/?url=github.com/n3dhir.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@n3dhir" /></a>
<a href="https://github.com/ksp2000"><img src="https://images.weserv.nl/?url=github.com/ksp2000.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ksp2000" /></a>
<a href="https://github.com/quabynahdavis"><img src="https://images.weserv.nl/?url=github.com/quabynahdavis.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@quabynahdavis" /></a>
<a href="https://github.com/qinghuanandejiangshi"><img src="https://images.weserv.nl/?url=github.com/qinghuanandejiangshi.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@qinghuanandejiangshi" /></a>
<a href="https://github.com/qatcod"><img src="https://images.weserv.nl/?url=github.com/qatcod.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@qatcod" /></a>
<a href="https://github.com/CooperSheroy"><img src="https://images.weserv.nl/?url=github.com/CooperSheroy.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@CooperSheroy" /></a>
<a href="https://github.com/shahidbeig-a11y"><img src="https://images.weserv.nl/?url=github.com/shahidbeig-a11y.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@shahidbeig-a11y" /></a>
<a href="https://github.com/Kaban15"><img src="https://images.weserv.nl/?url=github.com/Kaban15.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Kaban15" /></a>
<a href="https://github.com/efcunha"><img src="https://images.weserv.nl/?url=github.com/efcunha.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@efcunha" /></a>
<a href="https://github.com/sukaimi"><img src="https://images.weserv.nl/?url=github.com/sukaimi.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@sukaimi" /></a>
<a href="https://github.com/rome-xi"><img src="https://images.weserv.nl/?url=github.com/rome-xi.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@rome-xi" /></a>
<a href="https://github.com/bsi-bcp"><img src="https://images.weserv.nl/?url=github.com/bsi-bcp.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@bsi-bcp" /></a>
<a href="https://github.com/rodion-gudz"><img src="https://images.weserv.nl/?url=github.com/rodion-gudz.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@rodion-gudz" /></a>
<a href="https://github.com/bjornmage"><img src="https://images.weserv.nl/?url=github.com/bjornmage.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@bjornmage" /></a>
<a href="https://github.com/kenanlabs"><img src="https://images.weserv.nl/?url=github.com/kenanlabs.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kenanlabs" /></a>
<a href="https://github.com/xzyj50609"><img src="https://images.weserv.nl/?url=github.com/xzyj50609.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@xzyj50609" /></a>
<a href="https://github.com/Ahmedtahoon2"><img src="https://images.weserv.nl/?url=github.com/Ahmedtahoon2.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Ahmedtahoon2" /></a>
<a href="https://github.com/Inference1"><img src="https://images.weserv.nl/?url=github.com/Inference1.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Inference1" /></a>
<a href="https://github.com/yzhkali"><img src="https://images.weserv.nl/?url=github.com/yzhkali.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@yzhkali" /></a>
<a href="https://github.com/levonk"><img src="https://images.weserv.nl/?url=github.com/levonk.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@levonk" /></a>
<a href="https://github.com/tripstar6000"><img src="https://images.weserv.nl/?url=github.com/tripstar6000.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@tripstar6000" /></a>
<a href="https://github.com/alkank"><img src="https://images.weserv.nl/?url=github.com/alkank.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@alkank" /></a>
<a href="https://github.com/Yi-111-a"><img src="https://images.weserv.nl/?url=github.com/Yi-111-a.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Yi-111-a" /></a>
<a href="https://github.com/The88788"><img src="https://images.weserv.nl/?url=github.com/The88788.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@The88788" /></a>
<a href="https://github.com/ac1982"><img src="https://images.weserv.nl/?url=github.com/ac1982.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ac1982" /></a>
<a href="https://github.com/agammann"><img src="https://images.weserv.nl/?url=github.com/agammann.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@agammann" /></a>
<a href="https://github.com/Claven07"><img src="https://images.weserv.nl/?url=github.com/Claven07.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Claven07" /></a>
<a href="https://github.com/AymenJeddou"><img src="https://images.weserv.nl/?url=github.com/AymenJeddou.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@AymenJeddou" /></a>
<a href="https://github.com/Thibaultjaigu"><img src="https://images.weserv.nl/?url=github.com/Thibaultjaigu.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Thibaultjaigu" /></a>
<a href="https://github.com/silvertakana"><img src="https://images.weserv.nl/?url=github.com/silvertakana.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@silvertakana" /></a>
<a href="https://github.com/sidhunt"><img src="https://images.weserv.nl/?url=github.com/sidhunt.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@sidhunt" /></a>
<a href="https://github.com/rubicon"><img src="https://images.weserv.nl/?url=github.com/rubicon.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@rubicon" /></a>
<a href="https://github.com/JoAdo07"><img src="https://images.weserv.nl/?url=github.com/JoAdo07.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@JoAdo07" /></a>
<a href="https://github.com/igormutton"><img src="https://images.weserv.nl/?url=github.com/igormutton.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@igormutton" /></a>
<a href="https://github.com/georgeatparallel"><img src="https://images.weserv.nl/?url=github.com/georgeatparallel.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@georgeatparallel" /></a>
<a href="https://github.com/BNTiyan"><img src="https://images.weserv.nl/?url=github.com/BNTiyan.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@BNTiyan" /></a>
<a href="https://github.com/ChaosCom"><img src="https://images.weserv.nl/?url=github.com/ChaosCom.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ChaosCom" /></a>
<a href="https://github.com/Alexis12119"><img src="https://images.weserv.nl/?url=github.com/Alexis12119.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Alexis12119" /></a>
<a href="https://github.com/kevin9327"><img src="https://images.weserv.nl/?url=github.com/kevin9327.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kevin9327" /></a>
<a href="https://github.com/ilya-bogin-keenable"><img src="https://images.weserv.nl/?url=github.com/ilya-bogin-keenable.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ilya-bogin-keenable" /></a>
<a href="https://github.com/harsHdokyc"><img src="https://images.weserv.nl/?url=github.com/harsHdokyc.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@harsHdokyc" /></a>
<a href="https://github.com/ALANDVO"><img src="https://images.weserv.nl/?url=github.com/ALANDVO.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ALANDVO" /></a>
<a href="https://github.com/HyperionBurn"><img src="https://images.weserv.nl/?url=github.com/HyperionBurn.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@HyperionBurn" /></a>
<a href="https://github.com/emirhantasli"><img src="https://images.weserv.nl/?url=github.com/emirhantasli.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@emirhantasli" /></a>
<a href="https://github.com/jayhemnani9910"><img src="https://images.weserv.nl/?url=github.com/jayhemnani9910.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jayhemnani9910" /></a>
<a href="https://github.com/ignamiranda"><img src="https://images.weserv.nl/?url=github.com/ignamiranda.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ignamiranda" /></a>
<a href="https://github.com/MoriDanWork"><img src="https://images.weserv.nl/?url=github.com/MoriDanWork.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@MoriDanWork" /></a>
<a href="https://github.com/suvshox-oss"><img src="https://images.weserv.nl/?url=github.com/suvshox-oss.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@suvshox-oss" /></a>
<a href="https://github.com/Swidan0"><img src="https://images.weserv.nl/?url=github.com/Swidan0.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Swidan0" /></a>
<a href="https://github.com/w21180239"><img src="https://images.weserv.nl/?url=github.com/w21180239.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@w21180239" /></a>
<a href="https://github.com/kjgggggg"><img src="https://images.weserv.nl/?url=github.com/kjgggggg.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kjgggggg" /></a>
<a href="https://github.com/TheoCui-Saulcy"><img src="https://images.weserv.nl/?url=github.com/TheoCui-Saulcy.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@TheoCui-Saulcy" /></a>
<a href="https://github.com/MatthewRobertDunn"><img src="https://images.weserv.nl/?url=github.com/MatthewRobertDunn.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@MatthewRobertDunn" /></a>
<a href="https://github.com/nk-batman21"><img src="https://images.weserv.nl/?url=github.com/nk-batman21.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@nk-batman21" /></a>
<a href="https://github.com/PowerTokens"><img src="https://images.weserv.nl/?url=github.com/PowerTokens.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@PowerTokens" /></a>
<a href="https://github.com/navzo"><img src="https://images.weserv.nl/?url=github.com/navzo.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@navzo" /></a>
<a href="https://github.com/motasimfuad"><img src="https://images.weserv.nl/?url=github.com/motasimfuad.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@motasimfuad" /></a>
<a href="https://github.com/thedevil11255"><img src="https://images.weserv.nl/?url=github.com/thedevil11255.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@thedevil11255" /></a>
<a href="https://github.com/kvianAR"><img src="https://images.weserv.nl/?url=github.com/kvianAR.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kvianAR" /></a>
<a href="https://github.com/TanmayShah29"><img src="https://images.weserv.nl/?url=github.com/TanmayShah29.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@TanmayShah29" /></a>
<a href="https://github.com/heydryft"><img src="https://images.weserv.nl/?url=github.com/heydryft.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@heydryft" /></a>
<a href="https://github.com/leucds2018-hub"><img src="https://images.weserv.nl/?url=github.com/leucds2018-hub.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@leucds2018-hub" /></a>
<a href="https://github.com/zhangkom"><img src="https://images.weserv.nl/?url=github.com/zhangkom.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@zhangkom" /></a>
<a href="https://github.com/noahkhomer18"><img src="https://images.weserv.nl/?url=github.com/noahkhomer18.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@noahkhomer18" /></a>
<a href="https://github.com/mentallyunstable-lab"><img src="https://images.weserv.nl/?url=github.com/mentallyunstable-lab.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@mentallyunstable-lab" /></a>
<a href="https://github.com/indraoverflow"><img src="https://images.weserv.nl/?url=github.com/indraoverflow.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@indraoverflow" /></a>
<a href="https://github.com/KHKRUTIK"><img src="https://images.weserv.nl/?url=github.com/KHKRUTIK.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@KHKRUTIK" /></a>
<a href="https://github.com/lxymvl"><img src="https://images.weserv.nl/?url=github.com/lxymvl.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@lxymvl" /></a>
<a href="https://github.com/tevasas"><img src="https://images.weserv.nl/?url=github.com/tevasas.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@tevasas" /></a>
<a href="https://github.com/FabioLeitao"><img src="https://images.weserv.nl/?url=github.com/FabioLeitao.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@FabioLeitao" /></a>
<a href="https://github.com/dirtious15"><img src="https://images.weserv.nl/?url=github.com/dirtious15.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@dirtious15" /></a>
<a href="https://github.com/eltociear"><img src="https://images.weserv.nl/?url=github.com/eltociear.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@eltociear" /></a>
<a href="https://github.com/Aniketchavan7"><img src="https://images.weserv.nl/?url=github.com/Aniketchavan7.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Aniketchavan7" /></a>
<a href="https://github.com/flipcyde101"><img src="https://images.weserv.nl/?url=github.com/flipcyde101.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@flipcyde101" /></a>
<a href="https://github.com/FNICKE"><img src="https://images.weserv.nl/?url=github.com/FNICKE.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@FNICKE" /></a>
<a href="https://github.com/georgehadji"><img src="https://images.weserv.nl/?url=github.com/georgehadji.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@georgehadji" /></a>
<a href="https://github.com/MuhammadAhmadRaza087"><img src="https://images.weserv.nl/?url=github.com/MuhammadAhmadRaza087.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@MuhammadAhmadRaza087" /></a>
<a href="https://github.com/prascli"><img src="https://images.weserv.nl/?url=github.com/prascli.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@prascli" /></a>
<a href="https://github.com/SASU004"><img src="https://images.weserv.nl/?url=github.com/SASU004.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@SASU004" /></a>
<a href="https://github.com/SHMOUKE"><img src="https://images.weserv.nl/?url=github.com/SHMOUKE.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@SHMOUKE" /></a>
<a href="https://github.com/Tushar49"><img src="https://images.weserv.nl/?url=github.com/Tushar49.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Tushar49" /></a>
<a href="https://github.com/Volko61"><img src="https://images.weserv.nl/?url=github.com/Volko61.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Volko61" /></a>
<a href="https://github.com/mamehi"><img src="https://images.weserv.nl/?url=github.com/mamehi.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@mamehi" /></a>
<a href="https://github.com/chuenchen309"><img src="https://images.weserv.nl/?url=github.com/chuenchen309.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@chuenchen309" /></a>
<a href="https://github.com/ixABK"><img src="https://images.weserv.nl/?url=github.com/ixABK.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ixABK" /></a>
<a href="https://github.com/zhangsheng377"><img src="https://images.weserv.nl/?url=github.com/zhangsheng377.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@zhangsheng377" /></a>
<a href="https://github.com/bogda23"><img src="https://images.weserv.nl/?url=github.com/bogda23.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@bogda23" /></a>
<a href="https://github.com/clauwebmartins"><img src="https://images.weserv.nl/?url=github.com/clauwebmartins.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@clauwebmartins" /></a>
<a href="https://github.com/iamraydoan"><img src="https://images.weserv.nl/?url=github.com/iamraydoan.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@iamraydoan" /></a>
<a href="https://github.com/OSBLACK"><img src="https://images.weserv.nl/?url=github.com/OSBLACK.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@OSBLACK" /></a>
<a href="https://github.com/xFleepyx"><img src="https://images.weserv.nl/?url=github.com/xFleepyx.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@xFleepyx" /></a>
<a href="https://github.com/aka-khannaji"><img src="https://images.weserv.nl/?url=github.com/aka-khannaji.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@aka-khannaji" /></a>
<a href="https://github.com/Cadenadb"><img src="https://images.weserv.nl/?url=github.com/Cadenadb.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Cadenadb" /></a>
<a href="https://github.com/rahulpandharkar"><img src="https://images.weserv.nl/?url=github.com/rahulpandharkar.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@rahulpandharkar" /></a>
<a href="https://github.com/yalongwastaken"><img src="https://images.weserv.nl/?url=github.com/yalongwastaken.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@yalongwastaken" /></a>
<a href="https://github.com/VictorVow"><img src="https://images.weserv.nl/?url=github.com/VictorVow.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@VictorVow" /></a>
<a href="https://github.com/Muriloapv"><img src="https://images.weserv.nl/?url=github.com/Muriloapv.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Muriloapv" /></a>

## Адмова ад адказнасці

**Гэты праект прызначаны для асабістых эксперыментаў і навучання, а не для прадакшна.** Бясплатныя тарыфы існуюць для таго, каб распрацоўшчыкі маглі рабіць на іх прататыпы; яны не з’яўляюцца стабільнай, падтрымліваемай асновай для інферэнсу, і ставіцца да іх як да такой не варта. Калі вы будуеце што-небудзь сур’ёзнае на аснове FreeLLMAPI, перад выпускам перайдзіце на платны API. Вашы адносіны з кожным апстрым-правайдэрам рэгулююцца ўмовамі, якія вы прынялі пры стварэнні акаўнта, — гэтыя ўмовы дзейнічаюць і тады, калі трафік праксіруецца праз гэты праект, і вы самі адказваеце за іх выкананне.

Тое, як ToS кожнага правайдэра ставіцца да асабістага проксі для аднаго карыстальніка — аналіз па правайдэрах, праведзены ў маі 2026 г., — знаходзіцца ў [docs/en/architecture/00-high-level-index.md#terms-of-service-review](../en/architecture/00-high-level-index.md#terms-of-service-review).

## Ліцэнзія

[MIT](../../LICENSE)
