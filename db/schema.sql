-- IFOMME: esquema do banco D1.
--
-- Cada coleção do aplicativo é uma tabela de documentos: um id de texto e um
-- corpo em JSON. O aplicativo foi escrito contra uma API de documentos, e
-- manter esse formato foi o que permitiu trocar o banco sem reescrevê-lo.
--
-- Quem protege os dados não é o banco, é a função em functions/api: ela lê o
-- cookie da visita, decide o que a pessoa pode ver e nunca aceita um dono
-- vindo do cliente.
--
-- Aplicar com: npm run db:schema

create table if not exists ongs (
  id          text primary key,
  data        text not null default '{}',
  updated_at  integer not null default (unixepoch()*1000)
);

create table if not exists posts (
  id          text primary key,
  data        text not null default '{}',
  updated_at  integer not null default (unixepoch()*1000)
);

create table if not exists perfis (
  id          text primary key,
  data        text not null default '{}',
  updated_at  integer not null default (unixepoch()*1000)
);

create table if not exists aprov (
  id          text primary key,
  data        text not null default '{}',
  updated_at  integer not null default (unixepoch()*1000)
);

create table if not exists chats (
  id          text primary key,
  data        text not null default '{}',
  updated_at  integer not null default (unixepoch()*1000)
);

create table if not exists campanhas (
  id          text primary key,
  data        text not null default '{}',
  updated_at  integer not null default (unixepoch()*1000)
);

create table if not exists doacoes (
  id          text primary key,
  data        text not null default '{}',
  updated_at  integer not null default (unixepoch()*1000)
);

-- Pedidos de proposta comercial: empresa, CNPJ e contato. O id do documento
-- é o identificador de quem pediu, e a API só devolve a linha de quem está
-- pedindo. Isto não é uma coleção aberta como o mural.
create table if not exists leads (
  id          text primary key,
  data        text not null default '{}',
  updated_at  integer not null default (unixepoch()*1000)
);

create table if not exists receb (
  id          text primary key,
  data        text not null default '{}',
  updated_at  integer not null default (unixepoch()*1000)
);

-- Dados privados de cada visitante. O uid vem do cookie, nunca do corpo da
-- requisição, então uma pessoa não alcança a linha de outra.
create table if not exists user_data (
  uid         text not null,
  id          text not null,
  data        text not null default '{}',
  updated_at  integer not null default (unixepoch()*1000),
  primary key (uid, id)
);

-- Quem pode inspecionar instituições e conceder o selo.
create table if not exists admins (
  uid         text primary key,
  criado_em   integer not null default (unixepoch()*1000)
);

create index if not exists ongs_atualizado      on ongs      (updated_at desc);
create index if not exists posts_atualizado     on posts     (updated_at desc);
create index if not exists campanhas_atualizado on campanhas (updated_at desc);

-- Contagem diária de perguntas ao assistente, para não estourar a cota
-- gratuita da IA. Guarda um código derivado da rede, nunca o endereço, e
-- nunca a pergunta.
create table if not exists chat_uso (
  chave  text not null,
  dia    text not null,
  n      integer not null default 0,
  primary key (chave, dia)
);

-- Rajada de escrita da API, por sessão e por rede. A função também cria esta
-- tabela se ela ainda não existir, para o site no ar não depender de uma
-- migração manual. Não guarda o endereço de rede, só um código.
create table if not exists api_rl (
  chave  text not null,
  janela integer not null,
  n      integer not null default 0,
  primary key (chave, janela)
);
