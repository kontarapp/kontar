// functions/index.js
const { onRequest } = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
admin.initializeApp();
const { criarApp } = require('./src/app');
const { criarRepo } = require('./src/repo');
exports.api = onRequest({ region: 'southamerica-east1', memory: '512MiB', timeoutSeconds: 120 },
  criarApp({ repo: criarRepo(admin.firestore()) }));

// Painel de custos (aba "Custos" do app, só o dono vê): orçamento do Google via Pub/Sub + uso do Firestore de hora em hora.
const { onMessagePublished } = require('firebase-functions/v2/pubsub');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const custos = require('./src/custos');
exports.orcamento = onMessagePublished({ topic: 'kontar-orcamento', region: 'southamerica-east1', memory: '256MiB' },
  async (ev) => { await custos.salvarOrcamento(admin.firestore(), ev.data.message.json); });
exports.uso = onSchedule({ schedule: 'every 60 minutes', region: 'southamerica-east1', memory: '256MiB', timeoutSeconds: 60 },
  async () => { await custos.coletarUso(admin.firestore(), custos.buscadorMonitoring(), process.env.GCLOUD_PROJECT || 'kontar-e2650'); });
