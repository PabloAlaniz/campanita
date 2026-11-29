# Hoja de ruta

## Hecho

- Política, resolución de canales, matriz efectiva y cambio de preferencias.
- Plantillas, catálogo de tipos y armado del aviso a partir de un evento.
- La bandeja: guardar sin duplicar, paginar por cursor, contar los no leídos y marcarlos como
  leídos, especificada como secuencias que cualquier base tiene que reproducir.
- Las preferencias guardadas, especificadas de la misma forma.
- Avisos en varios idiomas: cada tipo puede tener sus textos traducidos, y el aviso se redacta y
  se guarda en el idioma de quien lo recibe.
- Texto por canal: un tipo le da a un canal su propio título o cuerpo, redactado al entregar.
- Registro y reintento de entregas: qué pasó con cada entrega queda anotado, y lo que falló se
  reintenta con las esperas que da quien integra, repartido entre procesos sin repetir.
- Entrega diferida: el aviso se guarda y se le pasa a una función de despacho, para entregarlo
  desde la cola de quien integra.
- Vencimiento y borrado: un tipo dice cuánto vive su aviso, lo vencido deja de verse aunque no se
  haya borrado, y se borra uno por uno o por tandas.
- Restablecer preferencias: `null` en una celda la devuelve al valor de la política, y la matriz
  marca qué celdas se pueden restablecer.
- Un canal grabador para los tests de quien integra, que deja pasar el aviso por las reglas de
  verdad.
- El recorrido completo: una sola operación que arma el aviso, lo guarda y lo entrega por los
  canales que corresponden.
- El canal de email, con transporte intercambiable: SMTP (Python), HTTP genérico y Resend.
- El canal de Slack: cada persona conecta un canal con OAuth, sin tokens a la vista.
- El canal de push: los dispositivos de cada persona, cada uno por su transporte, con uno para
  dispositivos de Apple (APNs) y otro para navegadores (Web Push) en TypeScript.
- Avisos para un grupo: un tipo declara si le habla a una persona o a un grupo; el de grupo sale
  una vez, al destino del grupo, y deja una copia en la bandeja de cada miembro.
- Destinos por ámbito: los canales incluidos pueden elegir la dirección o el webhook a partir del
  aviso entero, así una persona o un grupo tiene un destino distinto en cada ámbito.
- No molestar: un horario por persona en el que los canales no interrumpen, salvo lo que la
  política marca como urgente.
- Almacenes incluidos, para avisos, preferencias y horarios: en memoria (Python y TypeScript), SQLite
  (Python), Cloudflare D1 (TypeScript) y Postgres (los dos: `pg`, Neon y postgres.js en
  TypeScript; psycopg 3 en Python).
- Vectores de conformidad, su generador independiente y un corredor de secuencias para quien
  escriba un adaptador.
- Núcleo en Python y en TypeScript, sin dependencias, pasando los mismos vectores.
- Publicado en npm y PyPI, con la misma versión en los dos.
- La bandeja por HTTP: un contrato especificado, con vectores, para leer la bandeja y cambiar
  preferencias y horario; el adaptador (Web Fetch en TypeScript, ASGI en Python), y del lado de
  la interfaz un cliente, un store con polling y acciones optimistas, y hooks de React.
- Avisos al instante: una señal de cambios (en memoria o con `LISTEN`/`NOTIFY` de Postgres) y un
  flujo de Server-Sent Events sobre el mismo contrato; el store lo escucha y, si se corta, vuelve
  a preguntar, sin preguntar con la pestaña oculta y esperando más cuando el servidor falla.

## Lo que sigue

1. **Más de push.** Los transportes en Python, uno para FCM, y del lado del navegador, suscribir
   y mostrar el aviso desde el service worker.
2. **Más de email.** SMTP en TypeScript, mensajes en HTML y qué hacer con los rebotes.
3. **Una sola pestaña escucha.** Hoy cada pestaña abre su propio flujo o pregunta por su cuenta;
   después, una sola, que les pasa el estado a las demás.
4. **Un servicio listo para desplegar.** El contrato HTTP en un proceso propio, con su base, para
   quien no quiera embeber la librería.
5. **Entregar después lo silenciado**: un resumen de lo que no salió durante el horario de no
   molestar, a partir de lo que el registro de entregas anotó como `silenced`.

## Fuera de alcance

- Flujos con pasos y esperas, y un editor visual de plantillas.
- Componentes con estilos para la campana: la librería da el estado y el contrato, el dibujo es
  de cada producto.
- Un catálogo de proveedores: se incluyen unos pocos canales de uso general; cualquier otro es
  un adaptador que escribe quien lo necesita.
- Autenticación y autorización: el núcleo recibe datos ya autorizados.
