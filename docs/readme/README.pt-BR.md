# FreeLLMAPI

**Uma API compatível com OpenAI para reunir modelos e cotas gratuitas de vários provedores.**

O FreeLLMAPI é um roteador de modelos de inteligência artificial que você executa localmente. Ele reúne provedores e endpoints personalizados em uma única API, escolhe um modelo disponível para cada solicitação e pode tentar outro quando houver falhas ou limites de uso. As chaves dos provedores são armazenadas criptografadas.

[English](../../README.md) · [简体中文](README.zh-cn.md) · [العربية](README.ar.md) · **Português (Brasil)** · [Русский](README.ru.md) · [日本語](README.ja.md) · [Tiếng Việt](README.vi.md) · [Türkçe](README.tr.md) · [廣東話](README.zh-HK.md) · [한국어](README.ko.md) · [O'zbekcha](README.uz.md) · [Беларуская](README.be.md)

[Catálogo de modelos](https://freellmapi.co/models.html) · [Documentação completa em inglês](../en/README.md)

![Painel de modelos do FreeLLMAPI](../../repo-assets/github-hero.png)

## Recursos

- API compatível com OpenAI para chat, respostas, embeddings, imagens, áudio e outros recursos, conforme a disponibilidade dos provedores.
- Interfaces para clientes Anthropic, Gemini e, quando habilitada, Ollama.
- Roteamento automático, estratégias configuráveis e alternativas quando um provedor falha ou atinge um limite.
- Controle de uso por chave e painel para administrar provedores, modelos e estatísticas.
- Suporte a endpoints personalizados compatíveis com OpenAI, incluindo servidores locais.
- Catálogo de modelos atualizado por um feed assinado; as instalações gratuitas recebem o snapshot mensal, no qual cada modelo entra 30 dias depois de chegar ao feed ao vivo, enquanto os roteadores Premium recebem o modelo no mesmo dia.
- Integração com clientes e agentes de programação, incluindo Claude Code, Codex CLI, Gemini CLI, Cursor e outros.

A disponibilidade dos modelos e seus limites dependem de cada provedor e das chaves configuradas. Consulte o [catálogo](https://freellmapi.co/models.html) para conhecer as opções.

## Instalação

### Aplicativo para Windows e macOS

No Windows, instale pela [Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F). Também há instaladores para Windows e macOS na página de [lançamentos](https://github.com/tashfeenahmed/freellmapi/releases/latest). Os downloads para Windows fora da loja não são assinados; consulte as [instruções de verificação](../en/install/04-windows-warnings.md).

### Docker

Com o Docker instalado, execute em um terminal Bash (no Windows, use WSL ou outro ambiente Bash):

```bash
curl -fsSL https://freellmapi.co/install.sh | bash
```

O script cria o diretório `~/freellmapi`, gera uma chave de criptografia e inicia o contêiner. Você pode [examinar o script](https://freellmapi.co/install.sh) antes de executá-lo. Para Docker Compose e outras opções, consulte o [guia de instalação](../en/install/01-install.md).

### Desenvolvimento local no Windows

Requisitos: Node.js >= 20.18 e npm >= 10.

```powershell
git clone https://github.com/tashfeenahmed/freellmapi.git
cd freellmapi
npm install
$ENCRYPTION_KEY = node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
"ENCRYPTION_KEY=$ENCRYPTION_KEY`nPORT=3001" | Out-File -Encoding utf8 .env
npm run dev
```

Se você já estiver no diretório do projeto, comece em `npm install`. Preserve a chave de criptografia: alterá-la sem antes recriptografar os dados impedirá a leitura das credenciais existentes. Consulte o [guia de instalação](../en/install/01-install.md#local-development) para instruções de rotação e para macOS ou Linux.

## Primeiros passos

1. Abra [http://localhost:3001](http://localhost:3001). Com `npm run dev`, o painel de desenvolvimento fica em [http://localhost:5173](http://localhost:5173).
2. Na página **Keys**, adicione as chaves dos provedores que deseja usar.
3. Ajuste a ordem da **Fallback Chain**, se desejar.
4. Copie a chave unificada exibida no topo da página **Keys** e use-a nos seus aplicativos.

O primeiro acesso cria a conta do painel. A instalação padrão publica a porta somente neste computador (`127.0.0.1`), então um navegador neste computador cria a conta sem código. Se a porta estiver aberta para a sua rede local (`HOST_BIND=0.0.0.0`), se você usar `docker run` diretamente ou se houver um proxy reverso na frente, o formulário pedirá um código de configuração de uso único. O servidor mostra esse código no log ao iniciar: leia-o com `docker compose logs freellmapi`. Uma instalação anterior mantém o `docker-compose.yml` antigo e pede o código até que esse arquivo seja atualizado.

O painel oferece português entre os idiomas disponíveis; a opção pode ser alterada nas configurações.

## Usando a API

Configure seu cliente com a URL base `http://localhost:3001/v1` e a chave unificada. Por exemplo, usando o SDK Python da OpenAI:

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3001/v1",
    api_key="freellmapi-sua-chave-unificada",
)

resposta = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Explique o que é uma API em uma frase."}],
)

print(resposta.choices[0].message.content)
```

O modelo `auto` permite que o roteador escolha entre os modelos disponíveis. Para exemplos de streaming, ferramentas, visão e outros endpoints, consulte a [referência da API](../en/api/01-rest-api.md). O cabeçalho `X-Routed-Via` identifica o provedor e o modelo que atenderam à solicitação.

Para configurar agentes de programação, consulte o [guia de clientes e agentes](../en/clients/01-agent-clients.md) e a [lista de agentes compatíveis](../en/clients/02-supported-agents.md).

## Comandos do projeto

Na raiz do repositório:

```bash
npm run dev    # inicia os servidores de desenvolvimento
npm test       # executa os testes
npm run build  # gera as versões de produção
npm run lint   # verifica servidor e CLI
```

## Documentação e contribuição

- [README completo em inglês](../../README.md)
- [Instalação e implantação](../en/install/01-install.md)
- [Referência da API](../en/api/01-rest-api.md)
- [Arquitetura](../en/architecture/00-high-level-index.md)
- [Como contribuir](../../CONTRIBUTING.md)
- [Política de segurança](../../SECURITY.md)

O projeto é distribuído sob a [licença MIT](../../LICENSE).
