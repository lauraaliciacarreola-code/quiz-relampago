# Quiz Relámpago (versión con servidor propio)

Quiz en vivo con PIN y código QR. Los jugadores entran escaneando el QR con la cámara del celular, **sin crear cuenta ni iniciar sesión**.

## Qué incluye

- `server.js`: servidor en Node.js sin dependencias. Lleva las partidas, calcula los puntos y reparte los cambios en vivo.
- `public/index.html`: la página del juego (anfitrión y jugadores).
- `render.yaml`: configuración lista para publicarlo en Render.

## Probarlo en tu computadora

Necesitas Node.js 16 o más nuevo (https://nodejs.org).

```
node server.js
```

Abre http://localhost:3000. Si tus celulares están en la misma red Wi-Fi, el servidor también imprime la dirección de red local (algo como `http://192.168.1.20:3000`). Abre esa dirección en la computadora del anfitrión para que el QR apunte a ella.

## Publicarlo en internet (Render, plan gratuito)

1. Crea una cuenta en https://render.com y otra en https://github.com si aún no tienes.
2. Sube esta carpeta a un repositorio nuevo de GitHub (puedes arrastrar los archivos desde la página de GitHub con "Add file > Upload files").
3. En Render elige **New > Blueprint**, conecta tu repositorio y confirma. El archivo `render.yaml` ya trae la configuración.
   - Si prefieres hacerlo a mano: **New > Web Service**, runtime Node, comando de inicio `node server.js`, plan Free.
4. Cuando termine, Render te da una dirección con HTTPS (por ejemplo `https://quiz-relampago.onrender.com`).
5. Abre esa dirección en tu computadora, crea el juego y proyecta la pantalla. El QR ya apunta a esa dirección.

Otros servicios que aceptan Node.js también sirven (Railway, Fly.io, un servidor propio): lo único que necesitan es ejecutar `node server.js` y exponer el puerto de la variable `PORT`.

## Cómo se usa

1. **Anfitrión:** abre la dirección, toca **Preparar preguntas**, sube una imagen a cada pregunta, marca la respuesta correcta ("Hecha con IA" o "Es real") y toca **Crear juego**.
2. Proyecta la pantalla. Aparecen el QR y el PIN.
3. **Jugadores:** escanean el QR, escriben un apodo y tocan **Entrar**. Si entran a mano, abren la dirección y escriben el PIN.
4. El anfitrión toca **Empezar**. Cada pregunta se cierra cuando todos responden o se acaba el tiempo.

## Cosas que conviene saber

- **El estado vive en la memoria del servidor.** Si el servidor se reinicia, las partidas en curso y sus imágenes se pierden. En el plan gratuito de Render el servicio se duerme tras unos minutos sin uso y tarda cerca de un minuto en despertar: abre la dirección un poco antes de la sesión.
- **Usa una sola instancia del servidor.** Con varias copias, los jugadores podrían quedar en copias distintas.
- **Las imágenes se suben al crear el juego** y se borran al terminar la partida o a las 6 horas de inactividad. Si recargas el editor, tendrás que volver a subirlas (el texto de las preguntas sí se conserva en el navegador).
- **El código QR y las fuentes se cargan desde internet** (jsDelivr y Google Fonts). Si el QR no aparece, los jugadores pueden entrar con la dirección y el PIN que se muestran junto a él.
- **Límites:** 100 partidas a la vez, 300 jugadores por partida, 50 preguntas, 6 MB por imagen.
- **Privacidad:** el servidor no guarda nada en disco. Los apodos y las respuestas existen solo mientras dura la partida.
