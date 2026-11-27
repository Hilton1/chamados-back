import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import type { Contexto } from "../../middlewares/auth.js";
import { AppError } from "../../middlewares/erro.js";
import { registrarEvento, transicionar } from "./estado.js";
import { carregarOrdem, exigirGestor, visaoDe, whereGestao } from "./ordens.escopo.js";
import type { FiltroOrdens, NovaOrdemInput } from "./ordens.schemas.js";
import { INCLUDE_ORDEM, serializarOrdens } from "./ordens.serializer.js";

const HORA = 3_600_000;

/** A ordem no formato do front, como o perfil ativo a vê (com URLs assinadas). */
export async function responder(ctx: Contexto, id: string) {
  const o = await carregarOrdem(ctx, id);
  const [serializada] = await serializarOrdens([o], visaoDe(ctx), true);
  return serializada!;
}

export const obter = responder;

const ENCERRADAS: Prisma.OrdemWhereInput = { status: { in: ["CONCLUIDO", "CANCELADO"] } };

/** Situações da tela "Ordens de serviço" (mesmos filtros do front em app/(app)/ordens/page.tsx). */
const SITUACOES = {
  todos: {},
  urgentes: { urgencia: "URGENTE", NOT: ENCERRADAS },
  aguardando: { status: "AGUARDANDO_APROVACAO" },
  recebendo: { status: "ABERTO" },
  execucao: { status: "EM_EXECUCAO" },
  encerrados: ENCERRADAS,
} satisfies Record<NonNullable<FiltroOrdens["situacao"]>, Prisma.OrdemWhereInput>;

/** "Prontas para decisão": abertas com proposta válida ou aguardando aprovação. */
const PRONTAS: Prisma.OrdemWhereInput = {
  OR: [
    { status: "ABERTO", propostas: { some: { status: { not: "CANCELADA" } } } },
    { status: "AGUARDANDO_APROVACAO" },
  ],
};

function filtrosBase(ctx: Contexto, f: FiltroOrdens) {
  const filtros: Prisma.OrdemWhereInput[] = [whereGestao(ctx)];
  if (f.status) filtros.push({ status: f.status });
  if (f.urgencia) filtros.push({ urgencia: f.urgencia });
  if (f.busca) {
    const numero = /^#?\d+$/.test(f.busca) ? Number(f.busca.replace("#", "")) : undefined;
    filtros.push({
      OR: [
        { titulo: { contains: f.busca, mode: "insensitive" } },
        { local: { contains: f.busca, mode: "insensitive" } },
        ...(numero !== undefined && numero <= 2_147_483_647 ? [{ numero }] : []),
      ],
    });
  }
  return filtros;
}

// Urgentes primeiro (enum: NORMAL < URGENTE), depois as mais recentes.
const ORDEM_LISTA: Prisma.OrdemOrderByWithRelationInput[] = [{ urgencia: "desc" }, { createdAt: "desc" }];

export async function listar(ctx: Contexto, f: FiltroOrdens) {
  const base = filtrosBase(ctx, f);
  const porCategoria: Prisma.OrdemWhereInput[] = f.categoriaId
    ? [{ categorias: { some: { categoriaId: f.categoriaId } } }]
    : [];
  const filtros = [...base, ...porCategoria, SITUACOES[f.situacao ?? "todos"]];
  // Ativas primeiro (urgentes no topo), depois as encerradas: uma urgente cancelada não fica
  // acima do que ainda precisa de atenção.
  const ativas: Prisma.OrdemWhereInput = { AND: [...filtros, { NOT: ENCERRADAS }] };
  const encerradas: Prisma.OrdemWhereInput = { AND: [...filtros, ENCERRADAS] };
  const buscar = (where: Prisma.OrdemWhereInput, skip?: number, take?: number) =>
    take === 0
      ? Promise.resolve([])
      : prisma.ordem.findMany({ where, include: INCLUDE_ORDEM, orderBy: ORDEM_LISTA, skip, take });

  if (f.pagina === undefined) {
    const [a, e] = await Promise.all([buscar(ativas), buscar(encerradas)]);
    return serializarOrdens([...a, ...e], visaoDe(ctx), false);
  }

  // Página + contagens por situação (para o seletor e o resumo do cabeçalho). As contagens
  // respeitam a busca, mas não o tipo de serviço nem a situação escolhida, como a tela fazia.
  const contar = (extra: Prisma.OrdemWhereInput) => prisma.ordem.count({ where: { AND: [...base, extra] } });
  const chaves = Object.keys(SITUACOES) as (keyof typeof SITUACOES)[];
  const [totalAtivas, totalEncerradas, prontas, ...porSituacao] = await Promise.all([
    prisma.ordem.count({ where: ativas }),
    prisma.ordem.count({ where: encerradas }),
    contar(PRONTAS),
    ...chaves.map((k) => contar(SITUACOES[k])),
  ]);
  const inicio = (f.pagina - 1) * f.porPagina;
  const daAtivas = Math.max(0, Math.min(f.porPagina, totalAtivas - inicio));
  const [a, e] = await Promise.all([
    buscar(ativas, Math.min(inicio, totalAtivas), daAtivas),
    buscar(encerradas, Math.max(0, inicio - totalAtivas), f.porPagina - daAtivas),
  ]);
  return {
    itens: await serializarOrdens([...a, ...e], visaoDe(ctx), false),
    total: totalAtivas + totalEncerradas,
    pagina: f.pagina,
    porPagina: f.porPagina,
    contagens: { ...Object.fromEntries(chaves.map((k, i) => [k, porSituacao[i]])), prontas },
  };
}

/** Tipo de serviço que o perfil pode escolher (igual a `podeAbrirCategoria` do front). */
function podeAbrirCategoria(
  perfil: Contexto["perfil"],
  c: { ativa: boolean; interna: boolean; zeladorPodeAbrir: boolean },
) {
  if (!c.ativa) return false;
  if (perfil === "ADMIN") return true;
  if (c.interna) return false;
  if (perfil === "ZELADOR") return c.zeladorPodeAbrir;
  return true;
}

export async function criar(ctx: Contexto, input: NovaOrdemInput) {
  const condominio = await prisma.condominio.findUnique({ where: { id: input.condominioId } });
  const noEscopo = ctx.condominioIds === null || ctx.condominioIds.includes(input.condominioId);
  if (!condominio || !noEscopo)
    throw new AppError(403, "CONDOMINIO_INVALIDO", "Você não atua neste condomínio.");
  if (!condominio.ativo)
    throw new AppError(
      409,
      "CONDOMINIO_INATIVO",
      "Este condomínio está inativo: não dá para abrir ordens de serviço nele.",
    );

  const categorias = await prisma.categoria.findMany({ where: { id: { in: input.categoriaIds } } });
  if (categorias.length !== input.categoriaIds.length)
    throw new AppError(
      400,
      "SEM_TIPO",
      "Um dos tipos de serviço escolhidos não existe mais. Atualize a página e escolha de novo.",
    );
  if (categorias.some((c) => !podeAbrirCategoria(ctx.perfil, c)))
    throw new AppError(
      403,
      "TIPO_NAO_PERMITIDO",
      "Seu perfil não pode abrir ordens de serviço de um dos tipos escolhidos.",
    );

  const urgente = input.urgencia === "URGENTE";
  const horas = urgente ? (input.prazoUrgenteHoras ?? 2) : 48;
  const id = await prisma.$transaction(async (tx) => {
    const o = await tx.ordem.create({
      data: {
        condominioId: input.condominioId,
        criadoPorId: ctx.usuario.id,
        perfilCriador: ctx.perfil,
        titulo: input.titulo,
        descricao: input.descricao,
        local: input.local,
        urgencia: input.urgencia,
        exigeNotaFiscal: input.exigeNotaFiscal,
        prazoPropostasAte: new Date(Date.now() + horas * HORA),
        categorias: { create: input.categoriaIds.map((categoriaId) => ({ categoriaId })) },
      },
    });
    await registrarEvento(tx, o.id, {
      tipo: "ABERTO",
      texto: `Aberta por ${ctx.usuario.nome}`,
      autorId: ctx.usuario.id,
      marco: true,
    });
    return o.id;
  });
  return responder(ctx, id);
}

export async function cancelar(ctx: Contexto, id: string) {
  const o = await carregarOrdem(ctx, id);
  exigirGestor(ctx, o);
  if (o.status === "CONCLUIDO" || o.status === "CANCELADO")
    throw new AppError(409, "TRANSICAO_INVALIDA", "Esta ordem de serviço já foi encerrada.");
  await prisma.$transaction((tx) =>
    transicionar(
      tx,
      id,
      o.status,
      "CANCELADO",
      {
        tipo: "CANCELADO",
        texto: `Ordem de serviço cancelada por ${ctx.usuario.nome}`,
        autorId: ctx.usuario.id,
        marco: true,
      },
      { canceladoPorId: ctx.usuario.id, canceladoEm: new Date() },
    ),
  );
  return responder(ctx, id);
}
