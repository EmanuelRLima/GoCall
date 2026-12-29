import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat, unlink, utimes } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { analisarMidia, conferirDecodificacao } from './midia.js';
import { criarJuntadorDeGravacoes } from './juntar.js';

const executar = promisify(execFile);

// Trecho como o que converterGravacao entrega: MP4 com H.264 e AAC.
async function trecho(segundos, fonte, perfil) {
  const arquivo = path.join(tmpdir(), `${randomUUID()}.mp4`);
  await executar(ffmpegInstaller.path, [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `${fonte}=size=320x180:rate=30`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(segundos), '-c:v', 'libx264', '-profile:v', perfil, '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-movflags', '+faststart', arquivo,
  ]);
  return arquivo;
}

async function comPasta(tarefa) {
  const pasta = await mkdtemp(path.join(tmpdir(), 'salas-'));
  try {
    await tarefa(pasta);
  } finally {
    await rm(pasta, { recursive: true, force: true });
  }
}

test('primeiro trecho da sala não é juntado; o segundo devolve a chamada inteira', async () => {
  await comPasta(async (pasta) => {
    const juntador = criarJuntadorDeGravacoes({ pasta });
    // Perfis diferentes: cada página nova do navegador começa um codificador novo.
    const primeiro = await trecho(2, 'testsrc', 'baseline');
    const segundo = await trecho(3, 'smptebars', 'main');
    let completa = null;
    try {
      assert.equal(await juntador.guardarEJuntar('SalaTeste123', 1000, primeiro), null);
      completa = await juntador.guardarEJuntar('SalaTeste123', 2000, segundo);
      assert.equal(completa.trechos, 2);

      const analise = await analisarMidia(completa.caminho);
      assert.equal(analise.video.codec, 'h264');
      assert.equal(analise.audio.codec, 'aac');
      assert.ok(Math.abs(analise.duracao - 5) < 0.3, `duração: ${analise.duracao}`);

      const decodificacao = await conferirDecodificacao(completa.caminho);
      assert.equal(decodificacao.erros, 0);
      assert.ok(decodificacao.quadros >= 145 && decodificacao.quadros <= 155, `quadros: ${decodificacao.quadros}`);
    } finally {
      for (const arquivo of [primeiro, segundo, completa?.caminho]) if (arquivo) await unlink(arquivo).catch(() => {});
    }
  });
});

test('trechos entram na ordem em que começaram, não na ordem em que chegaram', async () => {
  await comPasta(async (pasta) => {
    const juntador = criarJuntadorDeGravacoes({ pasta });
    const tarde = await trecho(1, 'testsrc', 'baseline');
    const cedo = await trecho(1, 'smptebars', 'baseline');
    try {
      await juntador.guardarEJuntar('SalaOrdem', 5000, tarde);
      const completa = await juntador.guardarEJuntar('SalaOrdem', 3000, cedo);
      await unlink(completa.caminho);
      const nomes = (await readdir(path.join(pasta, 'SalaOrdem'))).sort();
      assert.ok(nomes[0].startsWith('000000000003000'), nomes.join(','));
      assert.ok(nomes[1].startsWith('000000000005000'), nomes.join(','));
    } finally {
      for (const arquivo of [tarde, cedo]) await unlink(arquivo).catch(() => {});
    }
  });
});

test('sala com nome estranho não vira pasta', async () => {
  await comPasta(async (pasta) => {
    const juntador = criarJuntadorDeGravacoes({ pasta });
    assert.equal(await juntador.guardarEJuntar('../fora', 1, '/nao/existe.mp4'), null);
    assert.deepEqual(await readdir(pasta), []);
  });
});

test('pasta de sala vencida é apagada', async () => {
  await comPasta(async (pasta) => {
    const juntador = criarJuntadorDeGravacoes({ pasta, validadeMs: 60 * 1000 });
    const arquivo = await trecho(1, 'testsrc', 'baseline');
    try {
      await juntador.guardarEJuntar('SalaVelha', 1, arquivo);
      const antiga = new Date(Date.now() - 2 * 60 * 1000);
      await utimes(path.join(pasta, 'SalaVelha'), antiga, antiga);
      await juntador.limparVencidas();
      await assert.rejects(stat(path.join(pasta, 'SalaVelha')));
    } finally {
      await unlink(arquivo).catch(() => {});
    }
  });
});

test('tarefas da mesma sala rodam uma de cada vez', async () => {
  const juntador = criarJuntadorDeGravacoes({ pasta: tmpdir() });
  const ordem = [];
  const espera = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  await Promise.all([
    juntador.emSerie('A', async () => { ordem.push('1 começa'); await espera(50); ordem.push('1 termina'); }),
    juntador.emSerie('A', async () => { ordem.push('2 começa'); }),
    juntador.emSerie('A', async () => { throw new Error('falha não trava a fila'); }).catch(() => {}),
    juntador.emSerie('A', async () => { ordem.push('4 começa'); }),
  ]);
  assert.deepEqual(ordem, ['1 começa', '1 termina', '2 começa', '4 começa']);
});
