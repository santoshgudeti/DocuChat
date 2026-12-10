import './config/load-env.js';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';

const app = express();
const port = Number(process.env.API_PORT ?? 4000);

app.use(helmet());
app.use(cors({ origin: process.env.WEB_ORIGIN ?? 'http://localhost:3000' }));
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'docuchat-api',
    timestamp: new Date().toISOString(),
  });
});

app.listen(port, () => {
  console.log(`DocuChat API listening on http://localhost:${port}`);
});
