import { copyFile, mkdir, readdir, rm, stat, unlink, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import path from 'path';
import { rodarFfmpeg } from './midia.js';

// Uma chamada pode render várias gravações: cada F5 do intérprete fecha a
// gravação da página que saiu e a página nova começa outra. No atendimento
// 253 (28/12/2026) foram 6 trechos somando 40 min, e o iLibras, que guarda um
// vídeo por atendimento, ficou só com o mais longo, de 12 min.
//
// Cada trecho convertido fica guardado por sala; a partir do segundo, os
// trechos são juntados em ordem num MP4 só, e é esse que vira o vídeo do
// atendimento. Sem recodificar: cada trecho passa por MPEG-TS (o H.264 leva os
// próprios cabeçalhos em cada trecho, então trechos de páginas diferentes
// convivem) e o concat do ffmpeg emenda os tempos.

const SALA_VALIDA = /^[A-Za-z0-9_-]{1,120}$/;
const VALIDADE_PADRAO_MS = 24 * 60 * 60 * 1000;

export function criarJuntadorDeGravacoes({ pasta, validadeMs = VALIDADE_PADRAO_MS, agora = () => Date.now() }) {
  const filas = new Map();

  // Um trecho por vez em cada sala: dois trechos terminando juntos não podem
  // montar dois "vídeos completos" diferentes, e o último aviso ao iLibras
  // tem de ser o da junção mais recente.
  function emSerie(sala, tarefa) {
    const anterior = filas.get(sala) || Promise.resolve();
    const atual = anterior.catch(() => {}).then(tarefa);
    filas.set(sala, atual);
    atual.finally(() => {
      if (filas.get(sala) === atual) filas.delete(sala);
    }).catch(() => {});
    return atual;
  }

  async function limparVencidas() {
    let nomes = [];
    try {
      nomes = await readdir(pasta);
    } catch (erro) {
      return;
    }
    for (const nome of nomes) {
      const pastaDaSala = path.join(pasta, nome);
      try {
        const info = await stat(pastaDaSala);
        if (agora() - info.mtimeMs > validadeMs) await rm(pastaDaSala, { recursive: true, force: true });
      } catch (erro) {
        // Outra limpeza chegou antes: nada a fazer.
      }
    }
  }

  /**
   * Guarda o trecho e, se a sala já tem outros, devolve o caminho do MP4
   * com todos juntos (quem chama apaga depois de usar). Com um trecho só,
   * devolve null: o próprio trecho já é o vídeo da chamada.
   */
  async function guardarEJuntar(sala, timestamp, arquivo) {
    if (typeof sala !== 'string' || !SALA_VALIDA.test(sala)) return null;

    await limparVencidas();

    const pastaDaSala = path.join(pasta, sala);
    await mkdir(pastaDaSala, { recursive: true });
    const instante = Number(timestamp) > 0 ? Math.floor(Number(timestamp)) : agora();
    await copyFile(arquivo, path.join(pastaDaSala, `${String(instante).padStart(15, '0')}-${randomUUID()}.mp4`));

    const trechos = (await readdir(pastaDaSala)).filter(nome => nome.endsWith('.mp4')).sort();
    if (trechos.length < 2) return null;

    const temporarios = [];
    const lista = path.join(tmpdir(), `${randomUUID()}.txt`);
    const saida = path.join(tmpdir(), `${randomUUID()}.mp4`);
    try {
      for (const trecho of trechos) {
        const ts = path.join(tmpdir(), `${randomUUID()}.ts`);
        temporarios.push(ts);
        await rodarFfmpeg([
          '-i', path.join(pastaDaSala, trecho),
          '-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-bsf:v', 'h264_mp4toannexb',
          '-f', 'mpegts', ts,
        ]);
      }
      await writeFile(lista, temporarios.map(ts => `file '${ts.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
      await rodarFfmpeg([
        '-f', 'concat', '-safe', '0', '-i', lista,
        '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart',
        saida,
      ]);
      return { caminho: saida, trechos: trechos.length };
    } catch (erro) {
      await unlink(saida).catch(() => {});
      throw erro;
    } finally {
      for (const arquivoTemporario of [...temporarios, lista]) await unlink(arquivoTemporario).catch(() => {});
    }
  }

  return { emSerie, guardarEJuntar, limparVencidas };
}
