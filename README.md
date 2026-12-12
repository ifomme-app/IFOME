# IFOMME

**Doe o que sobra para quem precisa, perto de você.**

Finalista do [Hack Brasil 2026](https://hackbrasil.com) na trilha **Cultura & economia criativa**.

- **Aplicativo:** https://ifomme.pages.dev
- **Sobre o projeto:** https://ifomme.pages.dev/sobre

O aplicativo abre direto na raiz. Não existe página intermediária.

## Por que Cultura & economia criativa

O IFOMME é uma comunidade criativa de bairro. A doação não fica num formulário: ela circula.

- **Mural de ações:** a ONG conta o que fez (ação realizada, agradecimento), pede o que precisa e chama para eventos.
- **Mutirões e eventos:** quem quer ajudar responde "Vou participar" e doa o próprio tempo, em oficinas, mutirões e atividades da ONG.
- **Seguir e compartilhar:** a pessoa segue as ONGs do bairro, apoia as publicações e compartilha, e a doação vira conversa na comunidade.
- **Jornada:** missões e níveis transformam o hábito de doar em participação contínua.

Próximo passo: vídeos curtos das ações das ONGs, com link direto para doar.

## O problema

Comida boa vai para o lixo enquanto milhões de pessoas vivem em insegurança alimentar. O gargalo não é falta de vontade de doar, são três fricções:

1. **Não saber para quem.** Quem quer doar não conhece a instituição do lado nem sabe do que ela precisa hoje.
2. **Medo de responder por um problema.** Mercado, padaria e restaurante temem responsabilidade sanitária e jurídica, mesmo com a lei a favor.
3. **A parte chata.** Combinar coleta, entrega e horário é onde a doação morre.

Do outro lado, a instituição não tem como avisar que hoje precisa de fralda e não de arroz.

## A solução

- **Necessidades declaradas.** Cada instituição publica o que precisa, quanto, com que urgência e em que horário recebe.
- **Busca por bairro.** O doador acha quem está perto, não uma lista nacional genérica.
- **Regras na hora da doação**, com a declaração obrigatória do doador registrada junto.
- **Segurança jurídica explicada.** Pela Lei 15.224/2025, doador e instituição só respondem por danos se houver dolo, e a doação não configura relação de consumo.
- **Cinco etapas acompanhadas**, da doação registrada ao impacto relatado, com a ONG confirmando cada uma.
- **Além do alimento:** roupas, material escolar, higiene, móveis, voluntariado e Pix.

**O IFOMME não processa pagamentos.** Mostra a chave Pix informada pela instituição e o doador paga pelo próprio banco.

## Arquitetura

| Camada | Escolha |
|---|---|
| Interface | HTML, CSS e JavaScript, sem framework |
| Hospedagem | Cloudflare Pages |
| API | Cloudflare Pages Functions |
| Banco | Cloudflare D1 |

```
public/index.html        o aplicativo, na raiz do site
public/sobre.html        a página que explica o projeto
public/ifomme-db.js      adaptador: coleção, documento e escuta sobre a API
functions/api/           a API, única parte que fala com o banco
db/schema.sql            tabelas
db/seed.sql              dados de exemplo
```

A camada de dados fica atrás de um adaptador com a interface de um banco de documentos. Foi isso que permitiu trocar o banco inteiro sem reescrever o aplicativo.

**Quem decide o acesso é o servidor.** A função lê um cookie que o navegador não consegue ler, resolve quem está pedindo e filtra os dados privados. O cliente nunca informa de quem é a linha que está lendo.

## Segurança da API

A sessão é anônima: o cookie `ifomme_uid` (HttpOnly, SameSite=Lax) identifica a visita, sem senha. Isso não autoriza a alterar o que é dos outros.

| Ação | Quem pode |
|---|---|
| Ler instituições, mural, perfis, aprovações, campanhas, doações, conversas e etapas | Qualquer visita. A segunda janela da demonstração depende disso |
| Ler e gravar `me` (preferências) e `leads` (empresa, CNPJ e contato) | Só a própria sessão. A equipe (`admins`) também lê os pedidos |
| Gravar o próprio perfil, conversa, doação ou confirmação de etapa | Só no documento cujo id é o da sessão |
| Cadastrar instituição | Qualquer sessão, e o servidor grava `pendente`. Não dá para nascer verificada |
| Recomendar (`indic`) | Qualquer sessão, e só pode somar 1 |
| Editar necessidades, texto, horário, Pix e categorias; publicar no mural | A sessão aprovada para aquela instituição |
| Checklist, observação e selo | Inspetor aprovado. O selo exige 80 pontos e a visita |
| Aprovar acesso, campanha, apagar instituição ou publicação de exemplo | Equipe, tabela `admins` |

Pedido de escrita: JSON de no máximo 128 KB, identificador com formato fixo, e no máximo 40 escritas por minuto por sessão. Outra origem é recusada. A resposta de erro não devolve detalhe do banco. A chave da IA fica só em `GEMINI_API_KEY`, fora do repositório.

## Como executar

```bash
npm install
npm run db:schema
npm run db:seed
npm run dev
```

Abre em http://localhost:3000. `db:schema` e `db:seed` gravam no D1 local. Para o banco de produção, use `npm run db:schema:remote` e `npm run db:seed:remote`.

O assistente com IA é opcional. Para ligá-lo no ambiente local, copie `.dev.vars.example` para `.dev.vars` e preencha a chave. Em produção, a chave fica num segredo do Cloudflare (`npx wrangler pages secret put GEMINI_API_KEY`). Sem chave, o assistente responde com as respostas prontas do próprio site.

Para publicar, faça o commit e o push antes e rode `npm run deploy -- public --project-name ifomme --branch main`. Assim o site no ar é sempre o código desta branch.

Site no ar: https://ifomme.pages.dev

## Dados

As instituições, publicações e números que aparecem no app nesta versão beta são de exemplo, sem instituição, pessoa, CNPJ ou chave Pix reais. As duas ONGs parceiras do piloto (@sejasoldado e @lacosdafraternidade) são reais e ainda não aparecem com dados no app.

## Documentação

- [docs/cloudflare.md](docs/cloudflare.md) — publicar e administrar
- [docs/estado.md](docs/estado.md) — estado do projeto e conformidade com o regulamento
- [docs/submissao.md](docs/submissao.md) — texto da submissão e roteiro do vídeo

## Licença

MIT. Ver [LICENSE](LICENSE).
