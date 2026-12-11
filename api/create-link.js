const crypto = require('crypto');
const { salvarPedido, buscarUltimoCurriculoPago } = require('./_lib/pedidos');

// O preço nunca vem do navegador: o cliente só manda qual plano escolheu,
// e o valor cobrado é sempre o definido aqui no servidor.
// Promoção de Fim de Ano (10/12/2026, pedido do Wesley): vale até 31/12/2026
// 23:59 de Brasília. Depois disso volta sozinha ao preço normal do PLANOS.
const PROMO_FIM = Date.parse('2027-01-01T00:00:00-03:00');
const PROMO_CENTS = { premium: 1690, estagio: 1290, 'primeiro-emprego': 1090 };
function centsDoPlano(plano, item) {
  if (Date.now() < PROMO_FIM && PROMO_CENTS[plano]) return PROMO_CENTS[plano];
  return item.cents;
}

const PLANOS = {
  basico: { cents: 990, description: 'Currículo Básico - WCurrículos' },
  premium: { cents: 1990, description: 'Currículo Premium - WCurrículos' },
  estagio: { cents: 1490, description: 'Currículo Estágio - WCurrículos' },
  // Kit Primeiro Emprego (14/11): currículo no modelo do Básico pra quem não
  // tem experiência + Modelo de Mensagem para Vagas já incluso no preço.
  'primeiro-emprego': { cents: 1290, description: 'Kit Primeiro Emprego - WCurrículos', mensagemInclusa: true },
  'carta-avulsa': { cents: 790, description: 'Carta de Apresentação avulsa - WCurrículos' },
  // Compra só de extras (upsell pós-entrega pelo bot do WhatsApp): não
  // cobra plano nenhum, só os order bumps escolhidos. Exige pelo menos um.
  extras: { cents: 0, description: 'Extras WCurrículos', somenteExtras: true },
  // Renovação do currículo no Mural de Oportunidades (21/11): o bot manda o
  // link pro cliente quando o currículo está pra sair do mural (15 dias).
  // Pago → o bot renova sozinho por mais 15 dias (src/muralRenovacao.js).
  'renovacao-mural': { cents: 490, description: 'Renovação no Mural de Oportunidades (+15 dias) - WCurrículos', renovacaoMural: true },
};

// Order bump opcional (tela de pagamento): carta de apresentação
// personalizada. Mesma regra acima — o cliente só manda um booleano, o
// preço cobrado vem sempre daqui.
const CARTA_APRESENTACAO = { cents: 290, description: 'Carta de Apresentação personalizada - WCurrículos' };
const MODELO_MENSAGEM = { cents: 350, description: 'Modelo de Mensagem para Vagas - WCurrículos' };
const CHECKLIST_ENTREVISTA = { cents: 190, description: 'Checklist Antes da Entrevista - WCurrículos' };
const SIMULADO_ENTREVISTA = { cents: 690, description: 'Simulado de Entrevista - WCurrículos' };
// Atualização (14/11): quem já comprou um currículo refaz por esse valor,
// com os dados antigos pré-preenchidos. Só vale pra telefone que já tem
// currículo pago no banco — conferido aqui no servidor.
const ATUALIZACAO = { cents: 490, description: 'Atualização de Currículo - WCurrículos' };
const PLANOS_ATUALIZAVEIS = ['basico', 'premium', 'estagio'];
// Combo (21/11): Atualização + mais 15 dias no Mural de Oportunidades.
// Atualização R$4,90 + este item R$3,00 = R$7,90. Só vale junto da atualização.
const COMBO_MURAL = { cents: 300, description: 'Mural de Oportunidades +15 dias - WCurrículos' };

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Método não permitido' });
    return;
  }

  const handle = process.env.INFINITEPAY_HANDLE;
  if (!handle) {
    res.status(500).json({ error: 'INFINITEPAY_HANDLE não configurado no servidor' });
    return;
  }

  const plano = req.body && req.body.plano;
  const dados = req.body && req.body.dados;
  const cartaApresentacao = Boolean(req.body && req.body.cartaApresentacao);
  let mensagemVagas = Boolean(req.body && req.body.mensagemVagas);
  const checklistEntrevista = Boolean(req.body && req.body.checklistEntrevista);
  const simuladoEntrevista = Boolean(req.body && req.body.simuladoEntrevista);
  const atualizacao = Boolean(req.body && req.body.atualizacao);
  const renovarMural = atualizacao && Boolean(req.body && req.body.renovarMural);
  const candidatoId = req.body && req.body.candidatoId;
  const item = PLANOS[plano];
  if (!item) {
    res.status(400).json({ error: 'Plano inválido' });
    return;
  }

  if (item.renovacaoMural && (!dados || !dados.tel || typeof candidatoId !== 'string' || !/^[A-Za-z0-9]{10,40}$/.test(candidatoId))) {
    res.status(400).json({ error: 'Renovação inválida' });
    return;
  }

  if (atualizacao) {
    if (!PLANOS_ATUALIZAVEIS.includes(plano) || !dados || !dados.tel) {
      res.status(400).json({ error: 'Atualização inválida' });
      return;
    }
    let anterior = null;
    try {
      anterior = await buscarUltimoCurriculoPago(dados.tel);
    } catch (err) {
      console.error('Falha ao conferir compra anterior:', err);
      res.status(500).json({ error: 'Não foi possível conferir sua compra anterior agora. Tente de novo.' });
      return;
    }
    if (!anterior) {
      res.status(403).json({ error: 'A atualização é só pra quem já comprou um currículo com esse WhatsApp.' });
      return;
    }
  }
  // No kit a mensagem já está no preço: entrega sempre, sem cobrar o bump.
  if (item.mensagemInclusa) mensagemVagas = true;

  const origin = req.headers.origin || `https://${req.headers.host}`;
  const orderNsu = crypto.randomUUID();

  // Plano "extras": não entra item de plano nenhum, só os bumps abaixo.
  const items = item.somenteExtras
    ? []
    : atualizacao
      ? [{ quantity: 1, price: ATUALIZACAO.cents, description: ATUALIZACAO.description }]
      : [{ quantity: 1, price: centsDoPlano(plano, item), description: item.description }];
  // Na "carta-avulsa" a carta É o produto (preço já embutido em PLANOS
  // acima) — não cobrar o order bump de novo por cima.
  if (renovarMural) {
    items.push({ quantity: 1, price: COMBO_MURAL.cents, description: COMBO_MURAL.description });
  }
  if (item.renovacaoMural) {
    // Renovação é só o item dela: nenhum order bump entra junto.
    items.length = 0;
    items.push({ quantity: 1, price: centsDoPlano(plano, item), description: item.description });
  }
  if (!item.renovacaoMural && cartaApresentacao && plano !== 'carta-avulsa') {
    items.push({ quantity: 1, price: CARTA_APRESENTACAO.cents, description: CARTA_APRESENTACAO.description });
  }
  if (!item.renovacaoMural && mensagemVagas && !item.mensagemInclusa) {
    items.push({ quantity: 1, price: MODELO_MENSAGEM.cents, description: MODELO_MENSAGEM.description });
  }
  if (!item.renovacaoMural && checklistEntrevista) {
    items.push({ quantity: 1, price: CHECKLIST_ENTREVISTA.cents, description: CHECKLIST_ENTREVISTA.description });
  }

  if (!item.renovacaoMural && simuladoEntrevista) {
    items.push({ quantity: 1, price: SIMULADO_ENTREVISTA.cents, description: SIMULADO_ENTREVISTA.description });
  }

  if (!items.length) {
    res.status(400).json({ error: 'Nenhum item selecionado' });
    return;
  }

  const totalCents = items.reduce((soma, i) => soma + i.price * i.quantity, 0);

  try {
    const ipRes = await fetch('https://api.checkout.infinitepay.io/links', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        handle,
        items,
        order_nsu: orderNsu,
        // Renovação volta pro mural (não pra home, que tentaria montar um currículo).
        redirect_url: item.renovacaoMural ? `${origin}/vagas.html?renovado=1` : `${origin}/`,
        webhook_url: `${origin}/api/webhook-infinitepay`,
      }),
    });

    const data = await ipRes.json();

    if (!ipRes.ok || !data.url) {
      res.status(ipRes.status || 502).json({ error: data.message || 'Erro ao criar link de pagamento' });
      return;
    }

    // Best-effort: se o navegador do cliente fechar antes de voltar do
    // checkout, esses dados guardados são o que permite ao check-payment.js
    // reconstruir o currículo depois, sem depender de sessionStorage/localStorage.
    if (dados) {
      try {
        await salvarPedido(orderNsu, {
          plano, dados, cartaApresentacao, mensagemVagas, checklistEntrevista, simuladoEntrevista,
          ...(atualizacao ? { atualizacao: true } : {}),
          ...(renovarMural ? { renovarMural: true } : {}),
          ...(item.renovacaoMural ? { renovacaoMural: true, candidatoId } : {}),
          paid: false,
          totalCents,
          // Link do checkout — o bot reenvia pro cliente que não pagou
          // (recuperação de pedido abandonado, ver wcurriculosRecuperacao.js).
          checkoutUrl: data.url,
          createdAt: new Date().toISOString(),
        });
      } catch (err) {
        console.error('Falha ao salvar pedido:', err);
      }
    }

    res.status(200).json({ url: data.url });
  } catch (err) {
    res.status(500).json({ error: 'Falha ao comunicar com a InfinitePay' });
  }
};
