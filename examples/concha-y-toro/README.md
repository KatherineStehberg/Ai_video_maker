# Relato «El marino, la plata y el vino: los orígenes de Concha y Toro»

Relato para Daniel (unas 1.540 palabras, 18 párrafos), listo para narrar **tal cual, palabra por palabra**.

| Archivo | Qué es |
| --- | --- |
| `relato.txt` | El texto exacto que se narra. Sólo el relato, sin las notas de revisión. |
| `narrar.mjs` | Lo lee con la voz local y entrega un solo MP3. No resume ni reescribe nada. |

## Sacar el audio (MP3)

Desde la raíz del repositorio:

```powershell
node examples/concha-y-toro/narrar.mjs
```

El resultado queda en `output/relatos/concha-y-toro/relato.mp3` (la carpeta `output/` no se sube a Git). Coste cero: usa la voz del sistema (SAPI en Windows) o Piper si está configurado en `.env`, y elige la mejor voz en español instalada.

Opciones: `--pausa 0.9` (segundos entre párrafos, 0,7 por defecto), `--velocidad -1` (más lento; de -10 a 10), `--texto` y `--salida` para usarlo con otro relato.

## Sacar un video narrado

En el editor (`npm start` → http://127.0.0.1:4321/editor.html), despliega **«Ya tengo el guion escrito»**, pega el contenido de `relato.txt` y deja la duración en «Automática». El flujo `pipeline` narra el guion completo sin recortarlo y monta escenas con subtítulos.
