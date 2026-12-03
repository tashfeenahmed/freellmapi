# FreeLLMAPI

**Uma API compatível com OpenAI para reunir modelos e cotas gratuitas de vários provedores.**

O FreeLLMAPI é um roteador de modelos de inteligência artificial que você executa localmente. Ele reúne provedores e endpoints personalizados em uma única API, escolhe um modelo disponível para cada solicitação e pode tentar outro quando houver falhas ou limites de uso. As chaves dos provedores são armazenadas criptografadas.

[English](README.md) · **Português (Brasil)** · [Catálogo de modelos](https://freellmapi.co/models.html) · [Documentação completa em inglês](docs/en/README.md)

![Painel de modelos do FreeLLMAPI](repo-assets/github-hero.png)

## Recursos

- API compatível com OpenAI para chat, respostas, embeddings, imagens, áudio e outros recursos, conforme a disponibilidade dos provedores.
- Interfaces para clientes Anthropic, Gemini e, quando habilitada, Ollama.
- Roteamento automático, estratégias configuráveis e alternativas quando um provedor falha ou atinge um limite.
- Controle de uso por chave e painel para administrar provedores, modelos e estatísticas.
- Suporte a endpoints personalizados compatíveis com OpenAI, incluindo servidores locais.
- Catálogo de modelos atualizado por um feed assinado; a versão gratuita recebe um retrato mensal, enquanto o plano premium recebe atualizações mais recentes.
- Integração com clientes e agentes de programação, incluindo Claude Code, Codex CLI, Gemini CLI, Cursor e outros.

A disponibilidade dos modelos e seus limites dependem de cada provedor e das chaves configuradas. Consulte o [catálogo](https://freellmapi.co/models.html) para conhecer as opções.

## Instalação

### Aplicativo para Windows e macOS

No Windows, instale pela [Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F). Também há instaladores para Windows e macOS na página de [lançamentos](https://github.com/tashfeenahmed/freellmapi/releases/latest). Os downloads para Windows fora da loja não são assinados; consulte as [instruções de verificação](docs/en/install/04-windows-warnings.md).

### Docker

Com o Docker instalado, execute em um terminal Bash (no Windows, use WSL ou outro ambiente Bash):

```bash
curl -fsSL https://freellmapi.co/install.sh | bash
```

O script cria o diretório `~/freellmapi`, gera uma chave de criptografia e inicia o contêiner. Você pode [examinar o script](https://freellmapi.co/install.sh) antes de executá-lo. Para Docker Compose e outras opções, consulte o [guia de instalação](docs/en/install/01-install.md).

### Desenvolvimento local no Windows

Requisitos: Node.js >= 20.18 e < 25, e npm >= 10.

```powershell
git clone https://github.com/tashfeenahmed/freellmapi.git
cd freellmapi
npm install
$ENCRYPTION_KEY = node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
"ENCRYPTION_KEY=$ENCRYPTION_KEY`nPORT=3001" | Out-File -Encoding utf8 .env
npm run dev
```

Se você já estiver no diretório do projeto, comece em `npm install`. Preserve a chave de criptografia: alterá-la sem antes recriptografar os dados impedirá a leitura das credenciais existentes. Consulte o [guia de instalação](docs/en/install/01-install.md#local-development) para instruções de rotação e para macOS ou Linux.

## Primeiros passos

1. Abra [http://localhost:3001](http://localhost:3001).
2. Na página **Keys**, adicione as chaves dos provedores que deseja usar.
3. Ajuste a ordem da **Fallback Chain**, se desejar.
4. Copie a chave unificada exibida na página **Keys** e use-a nos seus aplicativos.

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

O modelo `auto` permite que o roteador escolha entre os modelos disponíveis. Para exemplos de streaming, ferramentas, visão e outros endpoints, consulte a [referência da API](docs/en/api/01-rest-api.md). O cabeçalho `X-Routed-Via` identifica o provedor e o modelo que atenderam à solicitação.

Para configurar agentes de programação, consulte o [guia de clientes e agentes](docs/en/clients/01-agent-clients.md) e a [lista de agentes compatíveis](docs/en/clients/02-supported-agents.md).

## Comandos do projeto

Na raiz do repositório:

```bash
npm run dev    # inicia os servidores de desenvolvimento
npm test       # executa os testes
npm run build  # gera as versões de produção
npm run lint   # verifica servidor e CLI
```

## Documentação e contribuição

- [README completo em inglês](README.md)
- [Instalação e implantação](docs/en/install/01-install.md)
- [Referência da API](docs/en/api/01-rest-api.md)
- [Arquitetura](docs/en/architecture/00-high-level-index.md)
- [Como contribuir](CONTRIBUTING.md)
- [Política de segurança](SECURITY.md)

O projeto é distribuído sob a [licença MIT](LICENSE).
