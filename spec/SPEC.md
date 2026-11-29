# Especificación de campanita, versión 0 (borrador)

Todo port de campanita tiene que comportarse como se describe acá. Los archivos JSON de
`vectors/` son la prueba normativa: un port cumple cuando pasa todos los vectores. Los genera
`tools/gen_vectors.py`, una implementación independiente, para que ningún port se valide a sí
mismo.

La versión 0 es un borrador y puede cambiar sin aviso. Cubre siete cosas:

- **Por qué canales sale un aviso y qué puede cambiar el usuario**: la política, la resolución de
  canales, la matriz efectiva y el cambio de preferencias.
- **Cómo se arma un aviso**: las plantillas, el catálogo de tipos, los idiomas, el texto propio
  de cada canal y el paso de un evento a un aviso listo para guardar.
- **La bandeja**: guardar un aviso sin duplicarlo, listarlo por páginas, contar los no leídos,
  marcarlos como leídos, y borrarlos o dejarlos vencer, sobre cualquier base.
- **Las preferencias guardadas**: dónde queda lo que cambió cada persona, sobre cualquier base.
- **El recorrido completo**: de un evento a un aviso guardado y entregado por los canales que
  corresponden, con el registro de cada entrega y sus reintentos.
- **El email**: qué mensaje sale de un aviso y qué direcciones se aceptan.
- **La bandeja por HTTP**: el contrato con el que una interfaz lee la bandeja y cambia las
  preferencias y el horario de una persona, y se entera al instante de lo que cambió.

El spec no nombra categorías, canales ni tipos propios. Los que aparecen en los ejemplos y en los
vectores son datos de prueba.

## Nombres

El spec nombra las operaciones en `snake_case`. Cada port usa la convención de su lenguaje
(`resolve_channels` en Python, `resolveChannels` en TypeScript). Lo que no cambia entre ports son
los literales que viajan: `inapp`, las claves `default`, `locked` y `enabled`, y los motivos de
rechazo.

## Vocabulario

- Un **canal** es un medio por el que un aviso llega a una persona: `email`, `push`, `sms`.
- Una **categoría** agrupa avisos que comparten reglas: `security`, `activity`.
- Los dos son **identificadores**: texto que cumple `^[a-z][a-z0-9_-]{0,63}$`.
- **`inapp` está reservado.** Es la bandeja, no un canal de entrega. La notificación guardada
  *es* la entrega in-app; por eso `inapp` aparece en la política y en la matriz de preferencias,
  pero nunca en el resultado de la resolución de canales.

## Política

La política dice, para cada categoría y cada canal, qué pasa por defecto y si el usuario lo puede
cambiar. Es un dato de entrada: campanita no trae categorías ni canales propios.

```json
{
  "security": {
    "inapp": { "default": true, "locked": true },
    "email": { "default": true, "locked": true }
  },
  "activity": {
    "inapp": { "default": true, "locked": true },
    "email": { "default": false }
  }
}
```

Cada **celda** tiene:

- `default` (booleano, obligatorio): el valor cuando el usuario nunca tocó la celda.
- `locked` (booleano, opcional, por omisión `false`): el usuario no la puede cambiar.
- `urgent` (booleano, opcional, por omisión `false`): se entrega aunque la persona esté en su
  horario de [no molestar](#no-molestar).

Una política es **válida** cuando se cumple todo esto:

1. Es un objeto con al menos una categoría.
2. Cada clave de categoría y de canal es un identificador.
3. Cada categoría es un objeto de celdas, y cada celda es un objeto que sólo tiene `default` y,
   opcionalmente, `locked` y `urgent`, todos booleanos.
4. Cada categoría incluye `inapp` con `default: true` y `locked: true`. En `inapp`, `urgent` no
   cambia nada: la bandeja recibe siempre.

La regla 4 es la primera invariante del dominio: **la bandeja siempre recibe**. No es un canal
opcional, es donde la notificación vive.

La segunda invariante es una decisión de quien escribe la política y no del spec: marcar como
`locked` los canales de las categorías que no se pueden silenciar (típicamente seguridad). El
spec garantiza que una celda `locked` se respeta en todos lados.

Un port rechaza una política inválida al cargarla, antes de resolver nada.

## Overrides y canales disponibles

- Los **overrides** son las celdas que el usuario cambió, con la misma forma que la política pero
  con un booleano por celda: `{ "activity": { "email": true } }`. Se guardan sólo los cambios: un
  usuario que nunca tocó nada no tiene overrides y recibe los valores por defecto. Agregar una
  categoría o un canal a la política no requiere migrar datos.
- Un override sobre una categoría o un canal que la política no tiene se **ignora**. Es lo que
  queda cuando se saca algo de la política, y no es un error.
- Los **canales disponibles** son los que la instalación tiene configurados para entregar. Un
  canal puede estar en la política y no estar disponible todavía.

## Resolución de canales

`resolve_channels(política, categoría, overrides, disponibles)` devuelve el conjunto de canales
de entrega por los que sale un aviso de esa categoría.

```text
si la categoría no está en la política: devolver vacío

para cada (canal, celda) de la categoría:
    si canal == "inapp":            saltar
    si canal no está en disponibles: saltar
    habilitado = celda.default            si celda.locked
                 override, o celda.default si no hay override
    si habilitado: agregar canal

devolver el conjunto
```

- **Nunca devuelve `inapp`.**
- **Una celda `locked` ignora el override.** Un override viejo en contra no apaga un canal
  bloqueado.
- **Un canal no disponible se excluye**, aunque esté bloqueado en `true`. Encender un canal es
  configurar la instalación, no tocar esta lógica.
- El resultado es un conjunto. Cuando un port lo expone como secuencia, la ordena
  alfabéticamente. Los vectores lo guardan así.

## Matriz efectiva

`effective_matrix(política, overrides, disponibles)` devuelve lo que muestra una pantalla de
preferencias: para cada celda de la política, `enabled`, `locked` y `overridden`.

```text
enabled    = celda.default             si celda.locked
             override, o celda.default si no

locked     = celda.locked
             o (canal != "inapp" y canal no está en disponibles)

overridden = hay un override para la celda y no locked
```

- La interfaz no recalcula la política: la muestra. Por eso `locked` viaja en la respuesta.
- Un canal no disponible se informa como `locked` y conserva su `enabled`. Ofrecer un control que
  no hace nada es peor que decir que todavía no está.
- `inapp` no depende de los canales disponibles.
- `overridden` dice que la persona cambió esa celda y que la puede devolver a la política (ver
  abajo, "Restablecer"). Una celda bloqueada nunca está `overridden`, aunque tenga un override
  guardado: no se puede tocar, y el override no cuenta. Un override igual al valor por defecto sí
  la deja `overridden`: es una elección explícita.

## Cambio de preferencias

`validate_patch(política, patch, disponibles)` recibe las celdas que el usuario quiere cambiar,
con la forma de los overrides, y devuelve la lista de cambios a guardar o rechaza el pedido.

```text
para cada categoría del pedido, en orden:
    si no está en la política: rechazar (unknown_category, sin canal)
    para cada (canal, valor) de esa categoría, en orden:
        si el canal no está en la categoría: rechazar (unknown_channel)
        si el valor no es un booleano ni null: rechazar (invalid_value)
        si la celda está bloqueada:          rechazar (locked)
        si el canal no está disponible:      rechazar (unavailable)
        anotar el cambio

devolver los cambios
```

| Motivo | Cuándo |
|---|---|
| `unknown_category` | la categoría no está en la política |
| `unknown_channel` | el canal no está en esa categoría |
| `invalid_value` | el valor no es un booleano ni `null` |
| `locked` | la celda está bloqueada |
| `unavailable` | el canal no está disponible |

- **El orden es por punto de código Unicode**, primero de categoría y después de canal. Fija qué
  error se informa cuando hay más de uno. Ojo en los lenguajes que ordenan texto por unidades
  UTF-16: dan otro resultado fuera del plano básico.
- Una categoría desconocida se rechaza aunque no traiga celdas, y el error no lleva canal.
- `inapp` está siempre bloqueado, así que pedir cambiarlo da `locked`.
- La forma del pedido (un objeto de objetos) la valida quien lo recibe; el spec empieza cuando ya
  tiene esa forma.

- **Un pedido inválido se rechaza entero y no se guarda nada.** Una celda bloqueada no se ignora
  en silencio: si una interfaz la mandó, tiene un error y conviene que se entere.
- Un pedido vacío es válido y no produce cambios.
- Los cambios se devuelven en el mismo orden en que se revisan.
- Un cambio que deja la celda en su valor por defecto es válido y se guarda igual: el override
  explícito sobrevive a un cambio posterior del valor por defecto.

### Restablecer

`null` en una celda del pedido la **restablece**: borra el override, y la celda vuelve a seguir
a la política, también si después cambia su valor por defecto. El cambio que devuelve
`validate_patch` lleva `enabled: null`.

- Restablecer pasa por las mismas reglas que cambiar: una celda bloqueada da `locked` y un canal
  no disponible, `unavailable`. La matriz no ofrece restablecer esas celdas (no están
  `overridden`), así que una interfaz que lo pide tiene un error.
- Restablecer una celda que no tiene override es válido y no cambia nada.
- Para restablecer una categoría o todo, la interfaz manda `null` en cada celda `overridden` de la
  matriz. El spec no agrega otra forma: un pedido sigue siendo un conjunto de celdas.

## Plantillas

Una plantilla es texto con variables. Es a propósito lo mínimo, para que lo que una plantilla
puede hacer sea igual en todos los lenguajes.

- `{nombre}` se reemplaza por el valor de `nombre` en el payload. El nombre cumple
  `^[a-z][a-z0-9_]{0,63}$`.
- `{{` y `}}` son una llave literal.
- Cualquier otra `{` o `}` hace inválida la plantilla. No hay formatos, expresiones ni acceso a
  propiedades.

`render_template(plantilla, payload)`:

1. **Revisa la plantilla entera antes de mirar el payload.** Una plantilla inválida falla con
   `invalid_template` aunque antes le falte una variable.
2. Reemplaza las variables en orden de aparición. La primera que no se puede resolver corta:

| Motivo | Cuándo |
|---|---|
| `missing_variable` | el payload no tiene esa clave como propia |
| `invalid_variable` | el valor no es texto ni un entero mostrable |

- **Texto** se inserta tal cual. No se vuelve a interpretar: un valor `{b}` queda `{b}`.
- **Un entero** entre `-(2^53 - 1)` y `2^53 - 1` se escribe en base 10. Un número sin parte
  fraccionaria cuenta como entero (`3.0` es `3`, `-0.0` es `0`), porque JSON no distingue.
- Todo lo demás es `invalid_variable`: decimales, enteros fuera de ese rango, booleanos, nulos,
  listas y objetos.
- Las claves del payload que la plantilla no usa se ignoran.
- "Como propia" importa en los lenguajes donde los objetos heredan propiedades: `{constructor}`
  falta en un payload vacío.

## Catálogo

El catálogo dice qué tipos de aviso existen. Quien emite manda un tipo y un payload, y no sabe de
categorías ni de textos: eso se decide en un solo lugar. Como la política, es un dato de entrada.

```json
{
  "invitations.received": {
    "category": "invitations",
    "title": "Te invitaron a {project}",
    "body": "{inviter} te invitó al proyecto {project}."
  }
}
```

Un catálogo es **válido** contra una política cuando:

1. Es un objeto. Puede estar vacío.
2. Cada clave es un **identificador de tipo**: segmentos separados por puntos, cada uno con la
   forma `[a-z][a-z0-9_-]*`, y hasta 128 caracteres en total.
3. Cada entrada es un objeto que sólo tiene `category`, `title` y, opcionalmente, `body`,
   `audience`, `ttl_seconds`, `default_locale` y `channels`.
4. `category` es una categoría de la política.
5. `title` es un texto (ver [Idiomas](#idiomas)) cuyas plantillas son válidas y no vacías.
   `body`, si está, es un texto cuyas plantillas son válidas.
6. `audience`, si está, es `person` o `group`.
7. `ttl_seconds`, si está, es un entero de 1 a 2147483647 (no un booleano ni un número con
   decimales).
8. Los idiomas cumplen las reglas de [Idiomas](#idiomas).
9. `channels`, si está, cumple las reglas de [Texto por canal](#texto-por-canal).

Un port rechaza un catálogo inválido al cargarlo, antes de armar ningún aviso.

### Audiencia

`audience` dice a quién le habla un tipo:

- **`person`** (o sin `audience`): a una persona. El aviso sale por los canales que esa persona
  eligió, a sus destinos.
- **`group`**: a un grupo, como un equipo o un proyecto. El `recipient_id` es el del grupo y el
  aviso sale **una sola vez**, por los canales y a los destinos del grupo, no por los de cada
  miembro. A los miembros les queda una copia en su bandeja (ver
  [el recorrido completo](#el-recorrido-completo)).

Qué es un grupo y quiénes lo forman lo decide quien integra: campanita no guarda grupos ni
miembros. Las preferencias y el horario de no molestar de un grupo son los guardados con su
`recipient_id`, igual que los de una persona.

Un mismo hecho puede interesarle a una persona y a un grupo: son dos tipos, uno de cada
audiencia, y quien emite elige cuál manda o manda los dos.

### Idiomas

Un **texto** del catálogo (`title`, `body`, y los de cada canal) es una plantilla o un objeto que
va de un **idioma** a una plantilla:

```json
{
  "comments.new": {
    "category": "activity",
    "title": { "es": "{author} comentó", "en": "{author} commented" },
    "default_locale": "es"
  }
}
```

- Un idioma es un identificador opaco: texto de 1 a 35 caracteres, con letras ASCII, dígitos y
  guiones. **Se compara exacto**: `es-AR` y `es` son idiomas distintos, y `ES` no es `es`. El spec
  no negocia etiquetas ni recorta regiones, porque cada lenguaje lo hace distinto.
- Una entrada es **traducida** si alguno de sus textos es un objeto. Una entrada traducida tiene
  `default_locale`, y todos sus textos son objetos con exactamente los mismos idiomas, entre ellos
  `default_locale`. Una entrada que no es traducida no tiene `default_locale`.
- Cuál es el idioma por defecto lo decide quien escribe el catálogo: el spec no elige uno.

El idioma de un aviso se elige al armarlo, con la lista de idiomas de quien lo recibe, en orden de
preferencia:

```text
si la entrada no es traducida:   el aviso no tiene idioma (nulo)
si no: el primer idioma de la lista que la entrada tiene, o default_locale si ninguno
```

**El aviso se redacta y se guarda en ese idioma, y lo guarda en `locale`.** Lo que se lee de la
bandeja ya está redactado: verlo en otro idioma no cambia lo guardado, y borrar una traducción del
catálogo no rompe los avisos viejos.

### Texto por canal

`channels` le da a un canal un texto propio para ese tipo, en lugar del de la bandeja:

```json
{
  "comments.new": {
    "category": "activity",
    "title": "{author} comentó en {document}",
    "channels": { "sms": { "title": "{author} comentó" } }
  }
}
```

- Cada clave es un canal de la categoría en la política, que no es `inapp`.
- Cada valor es un objeto con `title`, `body` o los dos, y nada más. Son textos como los de la
  entrada: un `title` no puede quedar vacío, y en una entrada traducida son objetos con los
  mismos idiomas.
- Lo que el canal no redefine es lo de la bandeja: con sólo `title`, el cuerpo es el del aviso.

`render_for_channel(catálogo, aviso, canal)` devuelve el título y el cuerpo que recibe ese canal:

```text
variante = catálogo[aviso.type].channels[canal], si existe
si no hay variante: devolver el título y el cuerpo del aviso
idioma = aviso.locale si la variante lo tiene, si no default_locale
título = la variante redactada con aviso.payload, o el título del aviso si no la redefine
cuerpo = ídem con el cuerpo
si algo no se puede redactar, o el tipo ya no está en el catálogo:
    devolver el título y el cuerpo del aviso
```

- **Se redacta al entregar, con el payload guardado.** Por eso un aviso viejo usa el texto del
  catálogo de hoy. Si el catálogo cambió y ya no se puede redactar, vale el texto de la bandeja:
  una entrega nunca falla por un texto.
- El recorrido le pasa al canal el aviso con ese título y ese cuerpo. El aviso guardado no
  cambia.

### Vencimiento

`ttl_seconds` dice cuánto vive un aviso de ese tipo en la bandeja: el aviso **vence** a los
`ttl_seconds` segundos de guardado (ver [la bandeja](#la-bandeja)). Un tipo sin `ttl_seconds` no
vence nunca. El spec no trae una duración por defecto: cuánto dura un aviso lo decide quien
escribe el catálogo.

## Armado del aviso

`build_notification(catálogo, evento, idiomas)` convierte un evento en un aviso listo para
guardar, o lo rechaza. `idiomas` es la lista de idiomas de quien lo recibe, en orden; puede estar
vacía.

El **evento** es lo que manda quien emite:

| Campo | Forma |
|---|---|
| `type` | un tipo del catálogo |
| `recipient_id` | texto no vacío. Es opaco: campanita no lo interpreta |
| `payload` | un objeto; si falta, vale `{}` |
| `action_url` | texto no vacío, nulo o ausente |
| `scope` | texto no vacío, nulo o ausente |
| `dedupe_key` | texto no vacío, nulo o ausente |

Las revisiones van en este orden, y la primera que falla corta:

| Paso | Motivo | `detail` |
|---|---|---|
| 1. El tipo es texto y está en el catálogo | `unknown_type` | el tipo, o nulo si no es texto |
| 2. `recipient_id`, `payload`, `action_url`, `scope`, `dedupe_key`, en ese orden | `invalid_field` | el campo |
| 3. No hay campos desconocidos | `invalid_field` | el primero por punto de código |
| 4. Se arma el título | `missing_variable`, `invalid_variable` | la variable |
| 5. El título no queda vacío | `empty_title` | nulo |
| 6. Se arma el cuerpo, si el tipo lo tiene | `missing_variable`, `invalid_variable` | la variable |
| 7. Se arman los textos de cada canal, en orden de canal y título antes que cuerpo | `missing_variable`, `invalid_variable` | la variable |

- **Un campo desconocido se rechaza.** Un `dedup_key` mal escrito no puede perderse en silencio y
  dejar pasar duplicados.
- Las plantillas que se arman son las del idioma elegido. El paso 7 sólo revisa que se puedan
  armar: el texto de un canal no se guarda. Así un evento que no alcanza para algún canal se
  rechaza al avisar y no al entregar.
- **Vacío** quiere decir sin ningún carácter que no sea espacio (U+0020), tabulación, salto de
  línea o retorno de carro. La lista es fija porque "espacio" no significa lo mismo en cada
  lenguaje.
- Un texto vacío en `action_url`, `scope` o `dedupe_key` se rechaza: "no hay" se dice con nulo o
  dejando el campo afuera, de una sola forma.

El **aviso armado** tiene `recipient_id`, `type`, `category` (la del catálogo), `title`, `body`
(nulo si el tipo no tiene cuerpo), `action_url`, `payload`, `scope`, `dedupe_key` y `locale` (el
idioma elegido, o nulo si la entrada no es traducida), con los opcionales ausentes en nulo.

- **No tiene identificador ni fecha.** Los pone quien guarda.
- **El payload se guarda entero**, también lo que las plantillas no usaron: permite volver a
  redactar el aviso más adelante sin pedirle el evento a quien lo emitió.
- **`action_url` no se interpreta.** Quien la muestre como enlace tiene que revisar su esquema:
  el spec no impide un `javascript:`.

## La bandeja

La bandeja es lo que se guarda y se lee de un **almacén**. El spec no dice sobre qué base está
hecho; dice qué tiene que contestar. Un almacén cumple cuando reproduce, paso por paso, las
secuencias de `vectors/bandeja/`.

Un **aviso guardado** es un aviso armado más cuatro campos:

- `id`: texto. Lo provee quien llama y el almacén no lo interpreta.
- `created_at`: la fecha en que se guardó. La provee quien llama al guardar, nunca quien emite
  el evento.
- `expires_at`: la fecha en que vence, o nulo si no vence. La provee quien llama al guardar.
- `read_at`: nulo mientras no se leyó. Es lo único que cambia después de creado.

Las fechas tienen resolución de milisegundos. Los vectores las escriben como milisegundos desde
1970 (`created_at_ms`, `expires_at_ms`, `read_at_ms`).

Un aviso está **vencido** en un instante `t` cuando tiene `expires_at` y `expires_at <= t`. La
fecha se guarda con el aviso y no se deriva de nada global: cambiar el catálogo no cambia
cuándo vence lo que ya está guardado.

Tres reglas valen para todas las operaciones:

- **Todo pide el destinatario.** Un aviso sólo lo ve y lo cambia su `recipient_id`, comparado
  como texto exacto. Con el destinatario equivocado, un aviso se comporta como si no existiera.
- **El ámbito es un filtro, no un permiso.** Con un ámbito, entran los avisos de ese ámbito y los
  que no tienen ámbito (los avisos de cuenta se ven siempre). Sin ámbito, entran todos.
- **Lo vencido no se ve.** Las operaciones que reciben un instante tratan un aviso vencido en ese
  instante como si no existiera. Así lo correcto no depende de cuándo se borra lo vencido.

### Guardar

`add(aviso, id, created_at, expires_at)` devuelve el aviso guardado y si se creó. `expires_at`
es nulo o una fecha.

```text
si el aviso tiene dedupe_key y ya hay uno con el mismo recipient_id y dedupe_key:
    devolver ese aviso, creado = falso       no se escribe nada
si ya hay un aviso con ese id:
    rechazar con duplicate_id
guardar con read_at nulo y devolverlo, creado = verdadero
```

- **La clave es por persona.** La misma clave para otra persona crea otro aviso; la misma clave
  en otro ámbito, no.
- **El repetido no pisa nada.** Vuelve el aviso original tal como está, también si ya fue leído.
  El `id` y el contenido del repetido se descartan.
- **Sin clave, nada es un repetido.** Dos avisos idénticos sin clave son dos avisos.
- **La clave dura lo que dura el aviso.** Un aviso vencido que todavía está guardado sigue
  contando como repetido; uno borrado ya no, y el mismo evento vuelve a crear un aviso.
- **Revisar la clave y guardar es una sola operación.** Dos pedidos simultáneos con la misma
  clave dejan un solo aviso. Los vectores no pueden probar la simultaneidad: es responsabilidad
  de cada adaptador.

### Listar

`list(consulta)` devuelve una página y el cursor de la siguiente.

| Campo de la consulta | Efecto |
|---|---|
| `recipient_id` | obligatorio |
| `limit` | obligatorio; cuántos avisos como máximo |
| `cursor` | desde dónde seguir; ausente o nulo, desde el principio |
| `unread_only` | sólo los que tienen `read_at` nulo |
| `category` | sólo los de esa categoría |
| `scope` | el filtro de ámbito |
| `now` | un instante; ausente o nulo, no se filtra lo vencido |

- **El orden es del más nuevo al más viejo**: por `created_at` descendente y, a igual fecha, por
  `id` descendente comparado por punto de código Unicode. En UTF-8 eso es el orden de los bytes.
- **El cursor es la posición del último aviso de la página**: su `created_at` y su `id`. La
  página siguiente trae lo que está estrictamente después de esa posición en el orden. El cursor
  no necesita corresponder a un aviso que exista.
- **Los filtros se aplican antes de cortar la página.**
- **`next_cursor` es nulo cuando no queda nada más**, también si la página salió completa.
- Un aviso que llega entre una página y la siguiente no hace repetir ni saltear ninguno de los
  anteriores.
- `limit` tiene que ser un entero mayor que cero; si no, se rechaza con `invalid_limit`. El spec
  no fija un máximo.

### Contar los no leídos

`count_unread(recipient_id, scope, cap, now)` devuelve cuántos avisos visibles tienen `read_at`
nulo. Con `now`, lo vencido en ese instante no cuenta.

- Con `cap`, el resultado es el menor entre la cuenta y `cap`. Sirve a una interfaz que muestra
  "99+": no necesita el total exacto, y el almacén puede dejar de contar ahí.
- `cap` es nulo o un entero mayor que cero; si no, se rechaza con `invalid_cap`.

### Marcar como leído

`mark_read(id, recipient_id, read_at)` devuelve verdadero sólo si el aviso pasó de no leído a
leído.

- Si el aviso no existe, es de otra persona, ya estaba leído o está vencido en `read_at`, devuelve
  falso y no cambia nada.
- **La hora de lectura es la primera.** Marcar de nuevo no la mueve.

`mark_all_read(recipient_id, before, read_at, scope, category)` marca los avisos visibles, no
leídos, con `created_at` **estrictamente anterior** a `before`, y devuelve cuántos cambió.

- `before` es hasta dónde vio la persona. El corte estricto evita marcar como leído un aviso que
  llegó en el mismo instante y que la persona no llegó a ver.
- Los que ya estaban leídos conservan su hora.
- `read_at` es también el instante para lo vencido: lo vencido en `read_at` no se marca ni se
  cuenta.

### Leer uno

`get(id, recipient_id)` devuelve el aviso con ese `id` si es de esa persona, o nulo. No mira el
vencimiento: lo devuelve aunque esté vencido, y quien lo pide decide qué hacer con eso.

### Borrar

`delete(id, recipient_id)` borra un aviso y devuelve verdadero si había uno con ese `id` para esa
persona. Si no existe o es de otra persona, devuelve falso y no cambia nada.

`purge(now, limit)` borra hasta `limit` avisos vencidos en `now`, de cualquier persona, y
devuelve cuántos borró.

- **Borra primero lo que venció antes**: por `expires_at` ascendente y, a igual fecha, por `id`
  ascendente comparado por punto de código. Así quien purga por tandas avanza siempre.
- `limit` es obligatorio y tiene que ser un entero mayor que cero; si no, se rechaza con
  `invalid_limit`. El tamaño de la tanda lo decide quien integra.
- Cuándo y cada cuánto se purga también: campanita no trae un reloj ni un proceso propio.
- Una copia de un aviso de grupo es un aviso más: se borra y vence por su cuenta.

## Las preferencias guardadas

Lo que cambió cada persona se guarda en un **almacén de preferencias**. Igual que con la bandeja,
el spec no dice sobre qué base está hecho: un almacén cumple cuando reproduce las secuencias de
`vectors/preferencias-guardadas/`.

Lo guardado tiene la forma de los overrides: categoría → canal → booleano.

- `get_overrides(recipient_id, scope)` devuelve lo guardado para esa persona en ese ámbito. Quien
  nunca cambió nada no tiene nada guardado, y la respuesta es vacía.
- `save_changes(recipient_id, cambios, scope)` guarda una lista de cambios, cada uno con
  `category`, `channel` y `enabled`. `enabled` es un booleano o `null`, que borra lo guardado en
  esa celda.

Reglas:

- **Sólo se guardan los cambios.** Sin nada guardado valen los valores de la política, así que
  agregarle una categoría o un canal no requiere migrar datos.
- **El almacén no conoce la política.** Guarda la celda que le pasen. Qué se puede cambiar lo
  decide `validate_patch`, antes de guardar.
- **Guardar una celda que ya estaba la reemplaza.** Si un mismo pedido repite una celda, vale la
  última, sea un booleano o `null`.
- **Borrar no deja rastro.** Después de `null`, la celda no aparece en `get_overrides`, y una
  categoría que se queda sin celdas tampoco. Borrar una celda que no estaba no hace nada.
- **Un pedido se guarda entero o no se guarda.** Un pedido sin cambios no hace nada.
- **Cada ámbito es independiente.** Lo guardado sin ámbito no aparece al pedir un ámbito, ni al
  revés: acá no hay herencia. "Sin ámbito" y un ámbito de texto vacío son cosas distintas.
- **La persona, el ámbito, la categoría y el canal son texto exacto.** Ninguna combinación de
  valores se puede confundir con otra.

Para resolver los canales de un aviso, se le pasa a `resolve_channels` lo que devuelve
`get_overrides` para el destinatario y el ámbito del aviso.

## El recorrido completo

`notify(evento, id, created_at, miembros)` es la operación que usa quien quiere avisarle algo a
alguien. Trabaja con lo que una instalación tiene configurado: una política, un catálogo, un
almacén de avisos, un almacén de preferencias y una lista de canales de entrega. Puede tener una función de **idiomas**, `idiomas(recipient_id, ámbito)`, que devuelve la lista de
idiomas de esa persona o grupo en orden de preferencia; sin ella, la lista es vacía. Puede tener
además una función de **disponibilidad**, `disponibles(recipient_id, ámbito)`, que dice qué
canales tiene cada destinatario: los que activó y para los que hay a dónde mandar.

`miembros` sólo tiene sentido para un tipo de audiencia `group`: es la lista de quienes reciben
una copia en su bandeja, cada uno con el `id` que va a tener su copia. Puede faltar o estar
vacía.

```text
1. aviso = build_notification(catálogo, evento, idiomas(recipient_id, ámbito))
                                                       si se rechaza, termina: no se guardó nada
2. revisar los miembros, y armar la copia de cada uno:
       build_notification(catálogo, evento con el recipient_id del miembro, idiomas(miembro, ámbito))
                                                       si se rechaza, termina: no se guardó nada
3. expires_at = created_at + ttl_seconds del tipo, o nulo si el tipo no vence
   guardado = almacén.add(aviso, id, created_at, expires_at)   si se rechaza, termina
4. si no se creó (la clave ya existía):
       devolver el aviso que había, sin copias ni entregas
5. para cada miembro, en el orden en que vienen:
       almacén.add(su copia, id del miembro, created_at, expires_at)   si se rechaza, termina
6. overrides = preferencias.get_overrides(recipient_id, ámbito del aviso)
7. canales = resolve_channels(política, categoría, overrides, configurados ∩ disponibles)
8. en_silencio = el destinatario está ahora en su horario de no molestar
9. para cada canal, en orden por punto de código:
       si en_silencio y la celda no es `urgent`: anotar `silenced`, sin intentar la entrega
       si no: intentar la entrega con el texto de render_for_channel y anotar el resultado
10. devolver el aviso, que se creó, las copias y el resultado de cada canal
```

Los miembros se rechazan con `invalid_field` y `members` de detalle cuando:

- el tipo es de audiencia `person` y la lista no está vacía;
- un miembro no es un objeto con exactamente `recipient_id` e `id`, los dos texto no vacío;
- dos miembros tienen el mismo `recipient_id` o el mismo `id`.

Reglas de las copias:

- **Una copia es un aviso más en la bandeja del miembro**: mismo tipo, categoría, `action_url`,
  payload, ámbito y `dedupe_key`, y las mismas fechas. Se redacta en el idioma del miembro. Se lista, se cuenta y se marca
  como leída como cualquier otro.
- **Una copia no se entrega.** El aviso ya salió por los canales del grupo; mandarlo además a
  cada miembro es lo que la audiencia `group` evita. Por eso no se miran las preferencias ni el
  horario de los miembros.
- **La clave vale por persona, como siempre.** Si un miembro ya tenía un aviso con esa
  `dedupe_key`, su copia no se crea y se informa como no creada.
- **Si el aviso del grupo ya existía, no se hacen copias**: el repetido no hace nada.
- **Si el almacén rechaza una copia, el recorrido termina con ese error**: lo guardado hasta ahí
  queda y no se entrega nada. Un `id` repetido es un error de quien llama.

- **Primero se guarda, después se entrega.** La bandeja es la fuente de verdad: una entrega que
  falla nunca deshace el aviso ni sus copias.
- **Un repetido no se vuelve a entregar**, ni siquiera si la primera entrega falló. Los reintentos
  van por el [registro de entregas](#el-registro-de-entregas).
- **Las preferencias que valen son las del ámbito del aviso.** Un aviso sin ámbito usa lo
  guardado sin ámbito.
- **Los canales disponibles son los configurados**, y si la instalación tiene función de
  disponibilidad, sólo los que ella devuelve para el destinatario y el ámbito del aviso. Un canal
  que la política nombra pero no está disponible no se intenta, aunque esté bloqueado en
  encendido. Un canal que la función devuelve pero la instalación no tiene no cuenta.
- **Cada canal se intenta por separado.** Que uno falle no impide intentar los demás.

### Entrega diferida

Una instalación puede tener una función de **despacho**, `dispatch(aviso)`. Con ella, el recorrido
guarda el aviso y sus copias (pasos 1 a 5) y, en lugar de entregarlo, llama a `dispatch` con el
aviso guardado y devuelve sin entregas, con `dispatched` verdadero. La entrega la hace después quien integra, con `deliver`,
desde su cola o su proceso.

- `dispatch` se llama **después** de guardar, y sólo si el aviso se creó: un repetido no se
  despacha.
- Si `dispatch` lanza un error, el recorrido termina con ese error. El aviso ya quedó guardado.
- El spec no trae una cola: qué hace `dispatch` (encolar el `id`, publicar un mensaje) es de quien
  integra.

### Entregar un aviso guardado

`deliver(aviso)` hace sólo la entrega: los pasos 6 a 9 del recorrido, sobre un aviso que ya está
en el almacén. Sirve cuando el aviso lo guardó otro (un trigger de la base, otro servicio), para
la entrega diferida y para reintentar una entrega a mano.

- **No guarda el aviso ni mira la `dedupe_key`.** Cada llamada intenta los canales otra vez. Si la
  instalación tiene registro de entregas, cada intento se anota ahí.
- **Valen las preferencias, la disponibilidad y el horario de ahora**, no los del momento en que se
  guardó el aviso. El horario de no molestar se mira en el instante de la llamada.
- **No hace copias.** Se entrega al `recipient_id` del aviso, sea una persona o un grupo.
- La categoría es la del aviso. Si la política no la tiene, se rechaza con `invalid_field` y
  `category` de detalle, sin intentar ningún canal.

### Canales de entrega

Un canal recibe el aviso guardado y contesta uno de cuatro resultados:

| Resultado | Qué significa |
|---|---|
| `sent` | el proveedor aceptó el aviso |
| `expired` | el destino ya no existe y el adaptador lo tiene que olvidar |
| `failed` | no se pudo entregar |
| `skipped` | no había a dónde entregar; reintentar no sirve |

Un canal que lanza un error, o que contesta algo que no es uno de esos cuatro, cuenta como
`failed`.

Hay un quinto resultado, `silenced`, que no lo contesta un canal sino el recorrido: el canal no
se intentó porque la persona está en su horario de [no molestar](#no-molestar). Un canal que
contesta `silenced` cuenta como `failed`.

Cada canal resuelve sus propios destinos a partir del aviso: a qué dirección o a qué
dispositivos va no pasa por el núcleo. El destinatario y el ámbito viajan en el aviso, así que un
canal puede tener un destino distinto para cada ámbito de una misma persona o grupo.

Los canales configurados son **válidos** cuando cada identificador cumple la forma de
identificador, ninguno es `inapp` y ninguno se repite. Puede no haber ninguno: entonces los
avisos se guardan y no se entregan.

## El registro de entregas

Una instalación puede tener un **registro de entregas**: un almacén donde queda, para cada aviso y
cada canal, qué pasó con su entrega. Con el registro y una **secuencia de esperas**, las entregas
que fallaron se reintentan. Sin registro no se anota nada, y sin secuencia de esperas no se
reintenta: las dos cosas las configura quien integra.

### Una entrada

Hay como mucho una entrada por par (aviso, canal):

| Campo | Qué es |
|---|---|
| `notification_id`, `recipient_id`, `channel` | de qué entrega se trata |
| `outcome` | el último resultado: `sent`, `expired`, `failed`, `skipped` o `silenced` |
| `attempts` | cuántas veces se intentó la entrega |
| `last_attempt_at` | cuándo se anotó el último resultado |
| `next_attempt_at` | cuándo toca reintentar, o nulo si no hay reintento |
| `provider_message_id`, `error` | lo que contestó el canal, o nulo |

- **Sólo `failed` se reintenta.** `sent`, `expired` y `skipped` son finales: reintentarlos no
  cambia nada. `silenced` tampoco se reintenta acá.
- **Un intento es una llamada al canal.** Un canal que no se llamó (silenciado, o que ya no
  corresponde) no suma intentos.
- `error` es para una persona y cada port lo redacta: los vectores del recorrido no lo comparan.

### El almacén del registro

Como la bandeja, el registro es un puerto: un almacén cumple cuando reproduce las secuencias de
`vectors/registro/`.

- `save(entrada)` guarda la entrada, y reemplaza la que hubiera para el mismo aviso y canal.
- `list(notification_id)` devuelve las entradas de ese aviso, por `channel` en orden de punto de
  código.
- `due(now, limit, claim_until)` **reclama** las entradas que tocan: con `outcome` `failed`,
  `next_attempt_at` no nulo y no posterior a `now`, y sin un reclamo vigente en `now`. Las marca
  como reclamadas hasta `claim_until` y las devuelve, como mucho `limit`, por `next_attempt_at`
  ascendente, después `notification_id` y después `channel`, por punto de código.

Reglas:

- **Reclamar es una sola operación.** Dos procesos que piden lo que toca a la vez no reciben la
  misma entrada. Los vectores no pueden probar la simultaneidad: es responsabilidad de cada
  adaptador.
- **Un reclamo vence.** Si el proceso que reclamó se cae, la entrada vuelve a tocar después de
  `claim_until`. Un reclamo vigente es uno con `claim_until` posterior a `now`.
- **Guardar libera el reclamo.** El reclamo no es parte de la entrada: `list` no lo muestra.
- `limit` tiene que ser un entero mayor que cero; si no, se rechaza con `invalid_limit`.

### Anotar y reintentar

Con registro, cada entrega del recorrido o de `deliver` se anota:

```text
para cada canal entregado, en el instante t de la entrega:
    antes = la entrada que había para (aviso, canal), o ninguna
    intentos = antes.attempts, o 0
    si el canal se intentó: intentos = intentos + 1
    siguiente = t + esperas[intentos - 1]    si el resultado es failed y hay esa espera
                nulo                          si no
    guardar (aviso, canal, resultado, intentos, t, siguiente)
```

`esperas` es la secuencia de esperas en milisegundos, enteros mayores que cero, que da quien
integra. Con tres esperas, una entrega se intenta como mucho cuatro veces. El spec no trae una
secuencia por defecto.

`retry_due(now, limit, lease)` reintenta lo que toca:

```text
para cada entrada de registro.due(now, limit, now + lease), en orden:
    aviso = almacén.get(entrada.notification_id, entrada.recipient_id)
    si no hay aviso, o está vencido en now:   anotar skipped, sin intentar
    si no: entregar el aviso sólo por entrada.channel, con las reglas de ahora
           (preferencias, disponibilidad y no molestar, como deliver)
           si el canal ya no corresponde:     anotar skipped, sin intentar
    devolver (notification_id, channel, resultado)
```

- `lease` es cuánto dura el reclamo, en milisegundos: lo da quien llama, porque depende de cuánto
  tarda su canal más lento.
- Quién llama a `retry_due` y cada cuánto es de quien integra: campanita no trae un reloj ni un
  proceso propio.
- Un reintento silenciado se anota `silenced` y no vuelve a tocar. Entregar después lo
  silenciado está en la hoja de ruta.
- `t`, en el recorrido, es el `created_at` del aviso; en `deliver`, la hora de la llamada; en
  `retry_due`, `now`.

## No molestar

Cada persona puede definir un horario en el que los canales de entrega no la interrumpen. La
bandeja no se entera: el aviso se guarda igual y está ahí cuando la persona mire.

```json
{ "enabled": true, "start": "22:00", "end": "08:00", "timezone": "America/Lima" }
```

Un horario es **válido** cuando es un objeto que tiene exactamente estas cuatro claves:

- `enabled`: booleano. Apagado, el horario queda guardado pero no silencia nada.
- `start` y `end`: texto `HH:MM`, de `00:00` a `23:59`, siempre con dos dígitos y dos dígitos.
- `timezone`: texto de 1 a 64 caracteres entre letras ASCII, dígitos y `_ + - /`. Es el nombre
  de la zona horaria de la persona. El núcleo no lo interpreta.

`is_quiet(horario, minuto)` dice si un momento cae dentro del horario. `minuto` es el minuto del
día en la hora local de la persona, de 0 a 1439.

- Con `enabled` en `false`, nunca.
- Si `start` es menor que `end`, desde `start` inclusive hasta `end` exclusive.
- Si `start` es mayor que `end`, el horario cruza la medianoche: desde `start` hasta el final del
  día, y desde `00:00` hasta `end` exclusive.
- Si son iguales, el horario está vacío: nunca.

Reglas del recorrido:

- **El horario es del destinatario, no de un ámbito.** Vale para todos sus avisos. El de un grupo
  es el guardado con su `recipient_id`.
- **Quien nunca definió un horario no tiene ninguno.** Y una instalación sin almacén de horarios
  no silencia nada.
- **Una celda `urgent` se entrega igual.** Qué es urgente lo decide quien escribe la política.
- **Lo silenciado no se entrega después.** El resultado queda anotado como `silenced`; juntar lo
  silenciado y mandarlo más tarde es decisión de quien integra.
- **Pasar del instante al minuto local es asunto de cada port**, con la base de zonas horarias
  de su plataforma: es lo único de esta sección que los vectores no cubren. Si la plataforma no
  conoce la zona, la persona no está en silencio: ante la duda, se entrega.

El horario se guarda en un **almacén de horarios**, que cumple cuando reproduce las secuencias de
`vectors/silencio-guardado/`:

- `get_quiet_hours(recipient_id)` devuelve el horario de esa persona, o nada.
- `set_quiet_hours(recipient_id, horario)` lo guarda, reemplazando el que hubiera.

El almacén guarda el horario que le pasen, sin validarlo, y la persona es texto exacto.

## La señal de cambios

Una instalación puede tener una **señal**: el aviso de que la bandeja de alguien cambió. No dice
qué cambió, sólo a quién; quien escucha vuelve a leer. Es un puerto, así que vale igual para un
solo proceso que para varios con una base compartida.

- `subscribe(recipient_id, oyente)` hace que `oyente` se llame cada vez que se publique para ese
  destinatario. Devuelve con qué dejar de escuchar.
- `publish(recipient_id)` avisa a todos los que escuchan a ese destinatario, en cualquier proceso
  conectado a la misma señal.

Reglas:

- **El destinatario es texto exacto**, como en todo el spec: publicar para `Ana` no le avisa a
  quien escucha a `ana`.
- **Una publicación llega a cada oyente una vez**, y a los que escuchan en ese momento: no se
  guarda para quien se suscriba después.
- **La señal puede juntar publicaciones.** Varias seguidas para la misma persona pueden llegar
  como una sola, porque quien escucha vuelve a leer el estado entero.
- Un oyente que lanza un error no impide que se avise a los demás.

Quién publica:

- El recorrido, después de guardar un aviso nuevo: para su destinatario y para el de cada copia
  que se creó. Un repetido no publica.
- El adaptador HTTP, después de marcar como leído o borrar, cuando algo cambió.
- Lo que vence no publica: no hay un instante en que ocurra. Quien escucha lo nota la próxima vez
  que lee.

## La bandeja por HTTP

La bandeja, las preferencias y el horario de no molestar de una persona se pueden servir por HTTP
con un contrato fijo. Así una interfaz (la campanita de una web, una app, una extensión) habla
igual con cualquier backend que use campanita, en cualquier lenguaje. El contrato no agrega
reglas: cada ruta llama a una operación que ya está en este spec.

Un **adaptador HTTP** se monta bajo un prefijo que elige quien integra (`/api/avisos`, por
ejemplo). Las rutas de abajo son relativas a ese prefijo.

### Quién pide

El adaptador no autentica. Quien integra le pasa `resolve_recipient(pedido)`, que devuelve el
`recipient_id` de quien hace el pedido, o nada si no se sabe quién es.

- **El destinatario sale siempre de `resolve_recipient`.** Ninguna ruta acepta un `recipient_id`
  en la URL, en la consulta ni en el cuerpo: una persona no puede pedir la bandeja de otra.
- Si `resolve_recipient` no devuelve a nadie, la respuesta es `401` con `unauthenticated`.
- **El ámbito es un filtro, como en la bandeja.** Pedir un `scope` no da acceso a nada que no
  sea de la persona. Si una instalación necesita además que el ámbito sea uno de los de la
  persona, lo revisa antes de llegar al adaptador.

### Las rutas

| Método y ruta | Operación | Respuesta `200` |
|---|---|---|
| `GET /feed` | `list` | `{"items": [aviso], "next_cursor": texto o null}` |
| `GET /unread-count` | `count_unread` | `{"count": entero, "capped": booleano}` |
| `POST /feed/{id}/read` | `mark_read` | `{"changed": booleano}` |
| `POST /feed/read-all` | `mark_all_read` | `{"changed": entero}` |
| `DELETE /feed/{id}` | `delete` | `{"deleted": booleano}` |
| `GET /preferences` | `get_overrides` + `effective_matrix` | `{"categories": matriz}` |
| `PATCH /preferences` | `validate_patch` + `save_changes` | `{"categories": matriz}` |
| `GET /quiet-hours` | `get_quiet_hours` | `{"quiet_hours": horario o null}` |
| `PUT /quiet-hours` | validar + `set_quiet_hours` | `{"quiet_hours": horario}` |
| `GET /events` | `count_unread` cada vez que la señal avisa | un flujo de eventos (ver abajo) |

Las rutas de preferencias existen sólo si la instalación tiene política y almacén de
preferencias; las del horario, sólo si tiene almacén de horarios; `/events`, sólo si tiene señal.

El orden en que se decide un pedido:

```text
1. si la ruta no es del contrato:              no se atiende
2. si el método no es el de la ruta:           405 method_not_allowed
3. si resolve_recipient no devuelve a nadie:   401 unauthenticated
4. validar la consulta y el cuerpo:            400 o 422
5. correr la operación y responder 200
```

"No se atiende" depende del adaptador: uno que se monta dentro de un router deja pasar el pedido
para que siga su camino; una aplicación entera contesta `404` con `not_found`.

Toda respuesta es JSON (`application/json`) y lleva `cache-control: no-store`: es de una persona
y cambia en cualquier momento.

### Un aviso en la respuesta

```json
{
  "id": "n1", "type": "comments.new", "category": "activity",
  "title": "Ana comentó en Presupuesto", "body": null, "action_url": "/docs/7",
  "payload": {"author": "Ana"}, "scope": "acme",
  "locale": "es", "created_at": "2026-11-20T13:05:00.000Z", "expires_at": null, "read_at": null
}
```

- No lleva `recipient_id` (es quien pidió) ni `dedupe_key` (es del emisor).
- **Las fechas son texto ISO 8601 en UTC con milisegundos**: `AAAA-MM-DDTHH:MM:SS.mmmZ`, siempre
  con tres decimales y `Z`. Es el formato de `toISOString()` de JavaScript.

### `GET /feed`

Lista con la hora del servidor como `now`: lo vencido no aparece.

| Parámetro | Valor | Por omisión |
|---|---|---|
| `limit` | entero de 1 a 100, escrito en decimal y sin ceros a la izquierda | 20 |
| `cursor` | el `next_cursor` de la página anterior | desde el principio |
| `unread_only` | `true` o `false` | `false` |
| `category` | una categoría | todas |
| `scope` | un ámbito; vacío es el ámbito de texto vacío, no "sin ámbito" | sin ámbito |

- Un `limit` fuera de esa forma da `400` con `invalid_limit`; un cursor que no es uno de los que
  devuelve el adaptador, `400` con `invalid_cursor`; un `unread_only` que no es `true` ni `false`,
  o cualquier parámetro repetido, `400` con `invalid_query`.
- Los parámetros desconocidos se ignoran: los agregan proxies y cachés.
- **El cursor es opaco para la interfaz, pero está definido**, para que dos adaptadores den el
  mismo: es el base64url sin relleno (RFC 4648 §5) del UTF-8 de `<created_at_ms>:<id>`, con
  `created_at_ms` en decimal sin ceros a la izquierda y no mayor que 8640000000000000 (la
  fecha más lejana de JavaScript). El `id` puede tener `:`; separa el
  primero. Al leerlo, un texto que no vuelve a dar exactamente el mismo cursor al codificarlo de
  nuevo es inválido.

### `GET /unread-count`

| Parámetro | Valor | Por omisión |
|---|---|---|
| `cap` | entero de 1 a 1000 | 99 |
| `scope` | un ámbito | sin ámbito |

- Cuenta con `count_unread(recipient_id, scope, cap + 1, now)`, con la hora del servidor como
  `now`. `count` es el menor entre esa cuenta y
  `cap`, y `capped` es verdadero si la cuenta pasó de `cap`: la interfaz muestra `99+` sólo
  cuando hay más de 99, no cuando hay exactamente 99.
- Un `cap` fuera de esa forma da `400` con `invalid_cap`.

### `POST /feed/{id}/read` y `POST /feed/read-all`

- `{id}` es el segmento de la ruta, no vacío, decodificado: `%2F` es una `/` del id, no un
  separador. Por eso el adaptador mira la ruta como llegó, antes de decodificarla.
  Marca con la hora del servidor. `changed` es lo que devuelve `mark_read`: falso si el aviso no
  existe, es de otra persona o ya estaba leído. No es un error: la interfaz no tiene por qué
  distinguir esos casos, y un `404` diría si el id existe para otra persona.
- `read-all` recibe un objeto con `before` (obligatorio, una fecha con el formato de arriba),
  `scope` y `category` (texto o null, opcionales). `before` es el `created_at` del aviso más nuevo
  que la persona tiene a la vista **más un milisegundo**: el corte de `mark_all_read` es estricto
  y ese aviso también se vio. Marca con la hora del servidor.
- Un cuerpo que no es JSON, que no es un objeto, que tiene otras claves o valores de otro tipo, o
  un `before` sin el formato, da `400` con `invalid_body`.

### `DELETE /feed/{id}`

- `{id}` se lee igual que en `POST /feed/{id}/read`. `deleted` es lo que devuelve `delete`: falso
  si el aviso no existe o es de otra persona, por la misma razón que `changed`.
- No hay una ruta para purgar: purgar es de toda la instalación y no de una persona, así que lo
  corre quien integra, del lado del servidor.

### `GET /preferences` y `PATCH /preferences`

- Las dos aceptan `scope` en la consulta, con la misma forma que en `/feed`, y trabajan con lo
  guardado en ese ámbito.
- Los canales disponibles los da quien integra con `available(recipient_id)`. Si no los da, son
  todos los canales de la política.
- `PATCH` recibe el pedido de cambio con la forma de los overrides (`{"categoría": {"canal":
  valor}}`), donde `null` restablece la celda. Si no es un objeto de objetos, da `400` con `invalid_body`. Si `validate_patch` lo
  rechaza, da `422` con el motivo como código y además `category` y `channel`; no se guarda nada.
  Si no, guarda los cambios y responde la matriz que queda.

### `GET /quiet-hours` y `PUT /quiet-hours`

- `PUT` recibe el horario. Si no es válido (ver "No molestar"), da `422` con
  `invalid_quiet_hours`. Si la plataforma no conoce la zona horaria, `422` con `unknown_timezone`:
  con una zona desconocida el horario nunca silenciaría nada y la persona no se enteraría. Si no,
  lo guarda y lo devuelve.

### `GET /events`

Un flujo de [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html)
con el contador de no leídos, para no tener que preguntarlo cada tanto.

- Acepta `scope` y `cap`, con la misma forma y los mismos errores que `/unread-count`. Los errores
  se contestan como siempre, en JSON y antes de abrir el flujo.
- La respuesta es `200` con `content-type: text/event-stream`, `cache-control: no-store` y
  `x-accel-buffering: no` (sin esta, algunos proxies juntan la respuesta y no sale nada hasta que
  termina). No se comprime.
- Si quien integra configuró `retry_ms`, el flujo empieza con `retry: <retry_ms>`, que le dice al
  navegador cuánto esperar antes de reconectar. Si no, no lo manda.
- **Apenas se abre, manda el estado actual**, y después uno cada vez que la señal avisa por esa
  persona y el estado cambió respecto del último que mandó:

```text
event: unread
data: {"count":3,"capped":false}

```

- `data` es el cuerpo de `/unread-count`, en JSON compacto: sin espacios y con las claves en ese
  orden.
- **Los eventos son el estado, no lo que pasó**, así que no llevan `id` y no hay nada que
  reenviar: al reconectar, el primer evento ya es el estado actual. Un `Last-Event-ID` se ignora.
- Si quien integra configuró `keepalive_ms`, cada ese tiempo sin eventos manda un comentario (una
  línea que empieza con `:`), para que los proxies no corten la conexión por inactividad.
- Cuándo cortar es de quien pide: el adaptador deja de escuchar la señal cuando la conexión se
  cierra.
- En las plataformas que no mantienen conexiones abiertas, la instalación no configura señal y la
  interfaz sigue preguntando el contador cada tanto. El contrato es el mismo.

### Los errores

```json
{ "error": { "code": "invalid_limit", "message": "el límite tiene que ser un entero de 1 a 100" } }
```

| Código | Estado | Cuándo |
|---|---|---|
| `not_found` | 404 | la ruta no es del contrato (sólo una aplicación entera) |
| `method_not_allowed` | 405 | la ruta existe con otro método |
| `unauthenticated` | 401 | `resolve_recipient` no devolvió a nadie |
| `invalid_limit`, `invalid_cursor`, `invalid_cap`, `invalid_query` | 400 | la consulta |
| `invalid_body` | 400 | el cuerpo |
| los motivos de `validate_patch` | 422 | el cambio de preferencias, con `category` y `channel` |
| `invalid_quiet_hours`, `unknown_timezone` | 422 | el horario |

El `message` es para una persona y cada adaptador lo redacta: los vectores comparan el `code`, y
`category` y `channel` cuando están.

## Email

El canal de email separa dos cosas: qué se le dice a la persona y con qué se manda. El spec cubre
la primera, que es igual en todos los lenguajes; el transporte (SMTP, un servicio por HTTP) es
asunto de cada adaptador.

### La dirección

El canal no guarda direcciones: le pregunta a quien integra cuál es la de un destinatario.

Una dirección es **válida** cuando:

1. Es texto, de 3 a 254 caracteres.
2. Sólo tiene caracteres ASCII visibles (de `!` a `~`): sin espacios, sin caracteres de control
   y sin letras fuera de ASCII.
3. No tiene ninguno de `< > , ; : " ( ) [ ] \`.
4. Tiene exactamente una `@`, con algo antes y algo después.

La regla es más estricta que la del correo a propósito: una dirección que pasa no puede partir
una cabecera ni esconder un segundo destinatario. Deja afuera las direcciones con letras no ASCII
y las que llevan comillas.

Si el destinatario no tiene dirección, o la que tiene no es válida, el canal contesta `skipped` y
el transporte no se llama.

### El mensaje

`render_email(aviso)` arma el mensaje por omisión:

- **Asunto**: el título, con cada tramo de caracteres de control (U+0000 a U+001F y U+007F)
  convertido en un espacio. Un salto de línea en el título no puede terminar la cabecera.
- **Texto**: el cuerpo y la `action_url`, separados por una línea en blanco, con los que haya. Un
  cuerpo vacío es como no tener cuerpo. Si no hay ninguno de los dos, el texto es el título, sin
  tocar.

Quien integra puede reemplazar esta función. Aun así, el asunto que sale siempre pasa por la
misma limpieza de caracteres de control.

## Vectores

Cada archivo de `vectors/` cumple `schemas/vector.schema.json` y tiene `spec`, `id`, `kind` y sus
casos.

| `kind` | Qué prueba | Cada caso |
|---|---|---|
| `politica` | validación de la política | `policy`, `valid` |
| `canales` | resolución de canales | `category`, `overrides`, `available`, `expect` |
| `matriz` | matriz efectiva | `overrides`, `available`, `expect` |
| `preferencias` | cambio de preferencias | `patch`, `available`, `expect` |
| `plantilla` | plantillas | `template`, `payload`, `expect` |
| `catalogo` | validación del catálogo | `catalog`, `valid` |
| `aviso` | armado del aviso | `event`, `locales` (opcional), `expect` |
| `aviso-canal` | el texto de cada canal | `notification`, `channel`, `expect` |
| `bandeja` | la bandeja sobre un almacén | secuencia de pasos (ver abajo) |
| `preferencias-guardadas` | las preferencias sobre un almacén | secuencia de pasos (ver abajo) |
| `recorrido` | el recorrido completo | secuencia de pasos (ver abajo) |
| `recorrido-canales` | validación de los canales configurados | `channels`, `valid` |
| `silencio-validacion` | validez de un horario de no molestar | `setting`, `valid` |
| `silencio` | si un minuto cae en el horario | `setting`, `minute`, `expect` |
| `silencio-guardado` | los horarios sobre un almacén | secuencia de pasos (ver abajo) |
| `email-mensaje` | el mensaje por omisión | `notification`, `expect` |
| `email-direcciones` | validez de una dirección | `address`, `valid` |
| `http` | la bandeja por HTTP | secuencia de pasos (ver abajo) |
| `senal` | la señal de cambios | secuencia de pasos (ver abajo) |
| `registro` | el registro de entregas sobre un almacén | secuencia de pasos (ver abajo) |

Los vectores de `canales`, `matriz`, `preferencias` y `catalogo` llevan la `policy` una vez por
archivo; los de `aviso` y `aviso-canal` llevan además el `catalog`.

Los vectores de `bandeja`, `preferencias-guardadas`, `silencio-guardado`, `registro`, `senal`,
`recorrido` y `http` no tienen `cases` sino `steps`: una secuencia
que se corre en orden sobre un almacén vacío. Cada paso tiene `op`, sus argumentos y `expect`,
que es lo que la operación devuelve, o `{"error": motivo}` cuando la rechaza.

- En `bandeja`, `op` es `add`, `list`, `count_unread`, `mark_read`, `mark_all_read`, `get`,
  `delete` o `purge`. `add` puede traer `expires_at_ms` (sin la clave, nulo); la consulta de `list` y el
  paso `count_unread`, `now_ms` (sin la clave, nulo); `purge` trae `now_ms` y `limit`.
- En `preferencias-guardadas`, `op` es `save` (devuelve nulo; un cambio con `enabled: null` borra
  la celda) o `get`.
- En `silencio-guardado`, `op` es `set` (devuelve nulo) o `get` (devuelve el horario o nulo).
- En `senal`, `op` es `subscribe` (con `listener`, un nombre, y `recipient_id`), `unsubscribe`
  (con `listener`) o `publish` (con `recipient_id`); el `expect` de `publish` son los oyentes a los
  que les llegó, en el orden en que se suscribieron, y el de los otros dos es nulo.
- En `registro`, `op` es `save` (con `entry`, devuelve nulo), `list` (con `notification_id`) o
  `due` (con `now_ms`, `limit` y `claim_until_ms`). Las fechas de una entrada van en
  milisegundos: `last_attempt_at_ms` y `next_attempt_at_ms`.
- En `recorrido`, el vector trae la `policy`, el `catalog` y los `channels` configurados, y `op` es
  `notify` o `save` (guardar preferencias). Cada `notify` lleva `outcomes`: qué contesta cada
  canal en ese paso (por omisión, `sent`). Además de los cuatro resultados, `throws` hace que el
  canal lance un error; `garbage`, que conteste algo que no es un resultado; y `unknown`, que
  conteste un resultado con un valor que no existe. `op` también puede ser `quiet` (guardar el
  horario de no molestar de una persona), y entonces cada `notify` puede traer `local_minute`: el
  minuto local que el recorrido tiene que usar para el destinatario en ese paso. Un `notify`
  también puede traer `members`, la lista que recibe el recorrido. `expect` tiene `created`,
  `notification`, `copies` (cada una con `created` y `notification`, en el orden de los
  miembros), `attempted` (los canales intentados, en orden) y `deliveries`, o
  `{"error": {"reason", "detail"}}`.
  Un `notify` puede traer `available`: lo que devuelve la función de disponibilidad en ese paso
  (sin la clave, la instalación no tiene función). `op` también puede ser `deliver`: entrega otra
  vez el aviso guardado con ese `id` (uno que devolvió un `notify` anterior), con sus `outcomes`
  y, opcionales, `local_minute` y `available`; su `expect` tiene sólo `attempted` y `deliveries`.
  Un vector de recorrido puede traer `retry_delays_ms` (y entonces la instalación tiene registro
  de entregas con esas esperas) y `dispatch: true` (tiene función de despacho, que anota lo que
  recibe). Con registro, `op` también puede ser `retry`, con `now_ms`, `limit`, `lease_ms` y
  `outcomes`, cuyo `expect` es la lista de `(notification_id, channel, outcome)` y `attempted`; y
  `log`, con `id`, cuyo `expect` son las entradas del aviso sin `provider_message_id` ni `error`.
  Con despacho, el `expect` de cada `notify` trae además `dispatched`: si se llamó a `dispatch`.
  Un vector de recorrido puede traer `locales`: de cada `recipient_id` a su lista de idiomas (la
  función de idiomas; quien no está tiene la lista vacía). En un vector con `locales`, el `expect`
  de cada `notify` y `deliver` que entrega trae además `texts`: de cada canal intentado al `title`
  y `body` que recibió.
- En `http`, el vector trae la `policy` y los canales disponibles (`available`), y el adaptador
  arranca con un almacén de avisos, uno de preferencias y uno de horarios, vacíos. `op` es `add`
  (guarda un aviso directo en el almacén, como en `bandeja`) o `request`: un pedido con `as` (lo
  que devuelve `resolve_recipient`, o null), `method`, `path` (relativo al prefijo, ya
  codificado), `query` (una lista de pares, en orden), y `body` (JSON) o `raw_body` (texto tal
  cual). `at_ms` es la hora del servidor en ese pedido. `expect` es null si el adaptador no lo
  atiende, o `status` y `body`; en los errores se comparan `code`, `category` y `channel`. El
  vector puede traer `retry_ms` y entonces el adaptador tiene señal (en memoria) y esa opción. Un
  pedido a `/events` que abre el flujo se compara con `status`, `headers` (las tres de arriba) y
  `events`: lo que llegó hasta el primer evento, como una lista de `{"field", "value"}`
  (`retry`, `event`, `data`), sin los comentarios. Después de ese primer evento el corredor cierra
  la conexión.

`python3 tools/gen_vectors.py` los regenera; con `--check` falla si los archivos del repo no
coinciden con lo generado.
