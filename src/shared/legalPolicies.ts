export type LegalPolicyId = 'terms' | 'privacy' | 'intellectual_property';

export type LegalBlock =
  | { type: 'h2'; text: string }
  | { type: 'h3'; text: string }
  | { type: 'p'; text: string }
  | { type: 'ul'; items: string[] }
  | { type: 'meta'; lines: string[] }
  | { type: 'footer'; title: string; tagline: string; copyright: string };

export interface LegalPolicyDocument {
  id: LegalPolicyId;
  menuTitle: string;
  documentTitle: string;
  lastUpdated: string;
  blocks: LegalBlock[];
}

export const LEGAL_POLICIES: Record<LegalPolicyId, LegalPolicyDocument> = {
  terms: {
    id: 'terms',
    menuTitle: 'Términos del servicio',
    documentTitle: 'TÉRMINOS DE SERVICIO DE TELL TV',
    lastUpdated: '12 de diciembre de 2026',
    blocks: [
      { type: 'meta', lines: ['Última actualización: 12 de diciembre de 2026'] },
      {
        type: 'p',
        text: 'Estos Términos de Servicio regulan el acceso y uso de Tell TV, una plataforma digital que permite a los usuarios participar en una programación audiovisual compartida mediante la carga de videos y la asignación de turnos de transmisión.',
      },
      {
        type: 'p',
        text: 'Al crear una cuenta, acceder o utilizar Tell TV, aceptas estos Términos. Te recomendamos leerlos cuidadosamente antes de utilizar la aplicación.',
      },
      { type: 'h2', text: '1. Nuestra relación contigo' },
      {
        type: 'p',
        text: 'Bienvenido a Tell TV (en adelante, «Tell TV», «la Plataforma», «nosotros» o «nuestro servicio»).',
      },
      {
        type: 'p',
        text: 'Estos Términos constituyen un acuerdo entre el usuario y el operador de Tell TV y establecen las condiciones para acceder y utilizar la aplicación, sus funciones, servicios y contenido relacionado.',
      },
      {
        type: 'p',
        text: 'Tell TV permite a los usuarios enviar videos para que puedan formar parte de una programación audiovisual compartida, de acuerdo con los turnos, horarios, requisitos técnicos y reglas establecidos por la Plataforma.',
      },
      {
        type: 'p',
        text: 'En estos Términos, las palabras «usuario», «tú» y «tu» se refieren a cualquier persona que acceda o utilice Tell TV.',
      },
      {
        type: 'p',
        text: 'Tell TV podrá actualizar, modificar o ampliar sus funciones. Las condiciones aplicables dependerán de las características que se encuentren efectivamente disponibles.',
      },
      { type: 'h2', text: '2. Aceptación de los Términos' },
      {
        type: 'p',
        text: 'Al crear una cuenta, acceder o utilizar Tell TV, declaras que has leído y aceptado estos Términos, nuestra Política de Privacidad, nuestra Política de Propiedad Intelectual y las Normas de la Comunidad.',
      },
      {
        type: 'p',
        text: 'Si no estás de acuerdo con estas condiciones, debes abstenerte de utilizar la Plataforma.',
      },
      {
        type: 'p',
        text: 'Al utilizar Tell TV, declaras que tienes capacidad legal suficiente para aceptar estos Términos. Si eres menor de edad, tu utilización estará sujeta a los requisitos de edad y a las autorizaciones de tus padres, tutores o representantes legales que correspondan conforme a la legislación aplicable.',
      },
      {
        type: 'p',
        text: 'Tell TV podrá establecer restricciones adicionales de acceso cuando sean necesarias para cumplir con la legislación o proteger a los usuarios.',
      },
      {
        type: 'p',
        text: 'Si utilizas Tell TV en representación de una empresa u organización, declaras que tienes autorización suficiente para hacerlo y que dicha entidad acepta las condiciones aplicables.',
      },
      { type: 'h2', text: '3. Modificaciones a los Términos' },
      {
        type: 'p',
        text: 'Tell TV podrá modificar estos Términos cuando sea necesario, por ejemplo, debido a:',
      },
      {
        type: 'ul',
        items: [
          'Cambios en las funciones de la aplicación.',
          'Mejoras de seguridad y funcionamiento.',
          'Modificaciones en la infraestructura tecnológica.',
          'Cambios legales o regulatorios.',
          'Nuevas herramientas o modalidades de programación.',
        ],
      },
      {
        type: 'p',
        text: 'Cuando existan cambios importantes, procuraremos informar a los usuarios mediante una notificación dentro de la aplicación o por otro medio disponible.',
      },
      {
        type: 'p',
        text: 'La fecha de actualización aparecerá al principio del documento.',
      },
      {
        type: 'p',
        text: 'Cuando los cambios requieran una nueva aceptación, solicitaremos al usuario que los revise antes de continuar utilizando las funciones correspondientes.',
      },
      {
        type: 'p',
        text: 'Si no estás de acuerdo con los cambios, podrás dejar de utilizar Tell TV y solicitar la eliminación de tu cuenta conforme al procedimiento disponible.',
      },
      { type: 'h2', text: '4. Tu cuenta en Tell TV' },
      {
        type: 'p',
        text: 'Para utilizar determinadas funciones de Tell TV, es necesario crear una cuenta.',
      },
      { type: 'p', text: 'Al registrarte, aceptas:' },
      {
        type: 'ul',
        items: [
          'Proporcionar información verdadera y actualizada.',
          'Mantener la seguridad de tus credenciales de acceso.',
          'No compartir tu cuenta con personas no autorizadas.',
          'No utilizar la identidad de otra persona.',
          'Notificarnos si sospechas que alguien ha accedido a tu cuenta sin autorización.',
        ],
      },
      {
        type: 'p',
        text: 'Eres responsable de las actividades realizadas desde tu cuenta, en la medida en que sean atribuibles a tus acciones o a una falta de cuidado razonable de tus credenciales.',
      },
      {
        type: 'p',
        text: 'Tell TV podrá restringir, suspender o cerrar una cuenta cuando existan motivos razonables relacionados con fraude, incumplimiento de estos Términos, riesgos de seguridad, infracciones legales o daños a otros usuarios o a la Plataforma.',
      },
      {
        type: 'p',
        text: 'Cuando sea posible y apropiado, informaremos al usuario sobre la medida adoptada y sus motivos.',
      },
      { type: 'h3', text: '4.1. Eliminación de cuenta' },
      {
        type: 'p',
        text: 'Puedes solicitar la eliminación de tu cuenta mediante las opciones disponibles en la aplicación o a través del canal oficial de contacto.',
      },
      {
        type: 'p',
        text: 'La eliminación de una cuenta puede ocasionar la pérdida de acceso al perfil, historial, turnos y demás información asociada.',
      },
      {
        type: 'p',
        text: 'Los videos y archivos relacionados se eliminarán conforme a los procedimientos de conservación y eliminación de Tell TV.',
      },
      {
        type: 'p',
        text: 'Algunos registros podrán conservarse durante el tiempo estrictamente necesario cuando exista una obligación legal, una necesidad legítima de seguridad o una controversia pendiente, de acuerdo con nuestra Política de Privacidad.',
      },
      {
        type: 'p',
        text: 'La eliminación de una cuenta no garantiza que sea posible recuperar posteriormente su contenido o información.',
      },
      { type: 'h2', text: '5. Acceso y utilización de los servicios' },
      {
        type: 'p',
        text: 'Tell TV proporciona una plataforma para que los usuarios puedan participar en una programación audiovisual compartida.',
      },
      { type: 'p', text: 'Las funciones disponibles pueden incluir:' },
      {
        type: 'ul',
        items: [
          'Visualización de la programación.',
          'Creación y administración de una cuenta.',
          'Selección o solicitud de turnos.',
          'Carga de videos desde un dispositivo compatible.',
          'Consulta del estado de las solicitudes o reservas.',
          'Transmisión de videos conforme a la programación.',
          'Herramientas de administración y moderación.',
        ],
      },
      {
        type: 'p',
        text: 'Las funciones podrán modificarse, limitarse o suspenderse por razones técnicas, de seguridad, mantenimiento o cumplimiento legal.',
      },
      { type: 'h3', text: '5.1. Turnos y programación' },
      {
        type: 'p',
        text: 'Los turnos están sujetos a la disponibilidad, horarios, reglas y condiciones que establezca Tell TV.',
      },
      {
        type: 'p',
        text: 'Solicitar un turno no significa necesariamente que haya sido aprobado. La reserva se considerará confirmada únicamente cuando la Plataforma indique que ha sido aceptada.',
      },
      {
        type: 'p',
        text: 'El usuario debe respetar los horarios y requisitos correspondientes a su turno.',
      },
      {
        type: 'p',
        text: 'Tell TV podrá modificar, cancelar, reprogramar o suspender un turno cuando existan problemas técnicos, incumplimientos, contenido que requiera revisión o circunstancias que afecten la programación.',
      },
      {
        type: 'p',
        text: 'La Plataforma procurará comunicar estos cambios cuando sea posible.',
      },
      { type: 'h3', text: '5.2. Carga de videos' },
      {
        type: 'p',
        text: 'Los usuarios únicamente podrán enviar videos mediante las herramientas y métodos de carga habilitados por Tell TV.',
      },
      {
        type: 'p',
        text: 'Los archivos deberán cumplir con los requisitos técnicos, de duración, formato y contenido establecidos por la aplicación.',
      },
      {
        type: 'p',
        text: 'El envío de un video no garantiza su publicación o transmisión.',
      },
      {
        type: 'p',
        text: 'Tell TV podrá revisar, analizar, rechazar o retirar videos que incumplan estos Términos, las Normas de la Comunidad, la Política de Propiedad Intelectual o la legislación aplicable.',
      },
      { type: 'h3', text: '5.3. Prohibiciones generales' },
      { type: 'p', text: 'Al utilizar Tell TV, aceptas que no podrás:' },
      {
        type: 'ul',
        items: [
          'Utilizar la Plataforma para actividades ilegales.',
          'Crear cuentas falsas o suplantar a otras personas.',
          'Acceder a cuentas ajenas sin autorización.',
          'Intentar obtener acceso no autorizado a sistemas, servidores, bases de datos o archivos.',
          'Manipular turnos, reservas o mecanismos de programación.',
          'Intentar obtener ventajas mediante errores, vulnerabilidades o fallos técnicos.',
          'Interferir deliberadamente con el funcionamiento de la aplicación.',
          'Utilizar programas automatizados para recopilar información o manipular los servicios sin autorización.',
          'Distribuir virus, código malicioso o archivos perjudiciales.',
          'Realizar ataques, fraudes, amenazas o actividades de acoso contra otros usuarios.',
          'Utilizar Tell TV para enviar publicidad no autorizada, spam o mensajes fraudulentos.',
          'Copiar, modificar, descompilar o realizar ingeniería inversa de la aplicación, salvo cuando la legislación aplicable lo permita.',
          'Comercializar, revender o explotar los servicios de Tell TV sin autorización escrita.',
        ],
      },
      { type: 'h3', text: '5.4. Contenido prohibido' },
      {
        type: 'p',
        text: 'No podrás cargar, transmitir o poner a disposición contenido que:',
      },
      {
        type: 'ul',
        items: [
          'Infrinja derechos de autor, marcas registradas u otros derechos de terceros.',
          'Contenga material sexualmente explícito o explotación sexual.',
          'Promueva el abuso, explotación o cualquier forma de daño contra menores.',
          'Contenga amenazas creíbles o promueva violencia contra personas.',
          'Promueva el odio, hostigamiento o discriminación.',
          'Revele información personal o privada de terceros sin autorización.',
          'Contenga actividades ilegales o instrucciones destinadas a facilitar delitos.',
          'Promueva actividades peligrosas o conductas que puedan causar daños.',
          'Contenga material engañoso utilizado para cometer fraude.',
          'Incluya imágenes o grabaciones de personas sin respetar sus derechos y privacidad.',
          'Contenga cualquier otro material prohibido por la legislación o las Normas de la Comunidad.',
        ],
      },
      {
        type: 'p',
        text: 'Tell TV podrá establecer restricciones adicionales para proteger la seguridad y el bienestar de los usuarios.',
      },
      { type: 'h3', text: '5.5. Moderación y control del contenido' },
      {
        type: 'p',
        text: 'Tell TV podrá utilizar herramientas automatizadas y revisiones humanas para detectar contenido que incumpla sus políticas.',
      },
      {
        type: 'p',
        text: 'La revisión podrá realizarse antes o después de la transmisión, según las herramientas y procedimientos disponibles.',
      },
      { type: 'p', text: 'Cuando sea necesario, Tell TV podrá:' },
      {
        type: 'ul',
        items: [
          'Rechazar un video.',
          'Impedir temporalmente su transmisión.',
          'Retirar contenido de la programación.',
          'Solicitar información adicional.',
          'Suspender determinadas funciones.',
          'Suspender o cerrar cuentas que incumplan estas condiciones.',
        ],
      },
      {
        type: 'p',
        text: 'La moderación automatizada puede cometer errores. Los usuarios podrán utilizar los canales habilitados para solicitar una revisión cuando consideren que una decisión fue incorrecta.',
      },
      { type: 'h2', text: '6. Derechos de propiedad intelectual' },
      {
        type: 'p',
        text: 'Tell TV respeta los derechos de propiedad intelectual de sus usuarios y de terceros.',
      },
      {
        type: 'p',
        text: 'El nombre Tell TV, sus logotipos, diseños, interfaces, elementos gráficos, software, estructura y demás materiales propios de la Plataforma pertenecen a Tell TV o se utilizan bajo las licencias correspondientes.',
      },
      {
        type: 'p',
        text: 'No podrás copiar, distribuir, modificar, vender o explotar dichos materiales sin autorización, salvo cuando la legislación aplicable lo permita.',
      },
      {
        type: 'p',
        text: 'La utilización de Tell TV no te concede la propiedad de sus marcas, software o materiales.',
      },
      {
        type: 'p',
        text: 'Los derechos sobre los videos enviados por los usuarios se regulan en nuestra Política de Propiedad Intelectual.',
      },
      { type: 'h2', text: '7. Contenido' },
      { type: 'h3', text: '7.1. Contenido de Tell TV' },
      {
        type: 'p',
        text: 'La aplicación, su diseño, estructura, identidad visual, logotipos, elementos gráficos, software y demás materiales propios de Tell TV están protegidos por las normas aplicables de propiedad intelectual.',
      },
      { type: 'p', text: 'Salvo autorización expresa, no podrás:' },
      {
        type: 'ul',
        items: [
          'Copiar o reproducir la aplicación.',
          'Modificar sus elementos protegidos.',
          'Distribuir o comercializar sus componentes.',
          'Utilizar sus marcas o logotipos como si fueran propios.',
          'Crear productos derivados a partir de sus elementos protegidos.',
          'Utilizar sus materiales fuera de los usos autorizados.',
        ],
      },
      {
        type: 'p',
        text: 'Todos los derechos no concedidos expresamente permanecen reservados.',
      },
      { type: 'h3', text: '7.2. Contenido generado por los usuarios' },
      {
        type: 'p',
        text: 'Los usuarios conservan los derechos de propiedad que tengan sobre los videos y demás materiales originales que carguen en Tell TV.',
      },
      { type: 'p', text: 'Al enviar un video, declaras que:' },
      {
        type: 'ul',
        items: [
          'Eres su autor o tienes autorización suficiente para utilizarlo.',
          'Cuentas con los permisos necesarios sobre la música, imágenes, grabaciones y demás elementos incluidos.',
          'Tienes autorización para utilizar la imagen o voz de las personas que aparecen cuando sea necesario.',
          'El contenido no infringe derechos de terceros.',
          'Su utilización no incumple la legislación aplicable.',
        ],
      },
      { type: 'h3', text: '7.3. Licencia necesaria para prestar el servicio' },
      {
        type: 'p',
        text: 'Al cargar un video, concedes a Tell TV una licencia limitada, no exclusiva, gratuita y de alcance mundial, durante el tiempo necesario para prestar el servicio, para:',
      },
      {
        type: 'ul',
        items: [
          'Recibir el archivo.',
          'Almacenarlo temporalmente.',
          'Procesarlo y adaptarlo técnicamente cuando sea necesario.',
          'Revisarlo mediante herramientas de moderación.',
          'Incorporarlo a la programación cuando corresponda.',
          'Transmitirlo durante el turno autorizado.',
          'Realizar las operaciones técnicas necesarias para su reproducción.',
        ],
      },
      {
        type: 'p',
        text: 'Esta autorización se limita a los fines relacionados con el funcionamiento de Tell TV.',
      },
      {
        type: 'p',
        text: 'No implica que Tell TV adquiera la propiedad de tu video ni que pueda comercializarlo, publicarlo en otras plataformas o utilizarlo en campañas publicitarias independientes sin una autorización adicional cuando esta sea necesaria.',
      },
      {
        type: 'p',
        text: 'La licencia finalizará cuando el contenido deje de ser necesario para los fines autorizados, sin perjuicio de las copias técnicas o registros que deban conservarse temporalmente por razones legítimas o legales.',
      },
      { type: 'h3', text: '7.4. Transmisión y disponibilidad de los videos' },
      {
        type: 'p',
        text: 'Los videos se incorporan a la programación de acuerdo con los turnos y condiciones de Tell TV.',
      },
      {
        type: 'p',
        text: 'Tell TV no garantiza que un video sea transmitido en todos los casos. Su transmisión puede verse afectada por problemas técnicos, incumplimientos, moderación o circunstancias ajenas al control razonable de la Plataforma.',
      },
      {
        type: 'p',
        text: 'Los videos están destinados a su reproducción dentro del servicio y Tell TV no ofrece una función de descarga o guardado de videos para los espectadores.',
      },
      {
        type: 'p',
        text: 'Sin embargo, Tell TV no puede garantizar que terceros no utilicen herramientas externas para grabar una pantalla o capturar el contenido que visualizan.',
      },
      {
        type: 'p',
        text: 'Por ello, recomendamos no cargar información privada o material que no desees que otras personas puedan llegar a conocer.',
      },
      { type: 'h3', text: '7.5. Eliminación del contenido' },
      {
        type: 'p',
        text: 'Tell TV está diseñada para trabajar con videos de carácter temporal.',
      },
      {
        type: 'p',
        text: 'La intención del servicio es eliminar los archivos cuando ya no sean necesarios para su transmisión y funcionamiento.',
      },
      {
        type: 'p',
        text: 'El tiempo y el procedimiento efectivo de eliminación dependerán de los sistemas técnicos implementados y de las necesidades legítimas de seguridad, cumplimiento legal y resolución de incidentes.',
      },
      {
        type: 'p',
        text: 'No se garantiza la eliminación instantánea de todas las copias técnicas, respaldos o registros.',
      },
      {
        type: 'p',
        text: 'Los procedimientos específicos se describen en la Política de Privacidad.',
      },
      { type: 'h3', text: '7.6. Responsabilidad sobre el contenido' },
      {
        type: 'p',
        text: 'Cada usuario es responsable del contenido que carga y de contar con los derechos y permisos necesarios.',
      },
      {
        type: 'p',
        text: 'Tell TV no respalda automáticamente las opiniones, declaraciones o puntos de vista expresados en los videos de los usuarios.',
      },
      {
        type: 'p',
        text: 'La presencia de un video en la programación no significa que Tell TV comparta o apruebe necesariamente su contenido.',
      },
      { type: 'h2', text: '8. Indemnización y responsabilidad del usuario' },
      {
        type: 'p',
        text: 'En la medida permitida por la legislación aplicable, aceptas asumir responsabilidad por los daños, reclamaciones o gastos razonables que se deriven directamente de:',
      },
      {
        type: 'ul',
        items: [
          'Tu incumplimiento de estos Términos.',
          'La utilización ilegal de Tell TV.',
          'La infracción de derechos de terceros por contenido que hayas enviado.',
          'La utilización no autorizada de material protegido.',
          'El fraude o las actividades deliberadamente perjudiciales realizadas desde tu cuenta.',
        ],
      },
      {
        type: 'p',
        text: 'Esta disposición no elimina ni limita los derechos que la legislación aplicable reconoce a los consumidores ni establece responsabilidad por hechos que legalmente no puedan atribuirse al usuario.',
      },
      {
        type: 'p',
        text: 'Tell TV podrá tomar medidas razonables para defender sus derechos y atender reclamaciones relacionadas con el uso de la Plataforma.',
      },
      { type: 'h2', text: '9. Exclusión de garantías' },
      {
        type: 'p',
        text: 'Tell TV se proporciona conforme a su disponibilidad y a las condiciones técnicas existentes.',
      },
      {
        type: 'p',
        text: 'Aunque procuramos mantener una plataforma estable y segura, no garantizamos que:',
      },
      {
        type: 'ul',
        items: [
          'La aplicación esté disponible permanentemente.',
          'Todos los videos puedan reproducirse sin interrupciones.',
          'No ocurran errores técnicos.',
          'La conexión funcione en todos los dispositivos o redes.',
          'Los turnos estén disponibles en todo momento.',
          'Todas las funciones permanezcan sin cambios.',
          'Los sistemas de moderación detecten absolutamente todo el contenido que incumpla las reglas.',
        ],
      },
      {
        type: 'p',
        text: 'Podrán existir interrupciones por mantenimiento, actualizaciones, fallos de proveedores tecnológicos, problemas de conectividad o circunstancias fuera de nuestro control razonable.',
      },
      {
        type: 'p',
        text: 'Nada de lo establecido en estos Términos pretende excluir garantías o derechos que no puedan excluirse legalmente.',
      },
      { type: 'h2', text: '10. Limitación de responsabilidad' },
      {
        type: 'p',
        text: 'En la medida permitida por la legislación aplicable, Tell TV no será responsable por daños indirectos, incidentales o consecuenciales que no puedan atribuirse razonablemente a una conducta de la Plataforma.',
      },
      {
        type: 'p',
        text: 'Esto puede incluir pérdidas ocasionadas por:',
      },
      {
        type: 'ul',
        items: [
          'Problemas de conexión del usuario.',
          'Fallos de dispositivos personales.',
          'Interrupciones de servicios de terceros.',
          'Contenido enviado por otros usuarios.',
          'Uso no autorizado de una cuenta por causas ajenas al control razonable de Tell TV.',
          'Grabaciones externas realizadas por espectadores.',
          'Circunstancias de fuerza mayor.',
        ],
      },
      {
        type: 'p',
        text: 'Tell TV tomará medidas razonables para proteger la información y mantener el funcionamiento del servicio, pero no puede garantizar la ausencia absoluta de riesgos tecnológicos.',
      },
      {
        type: 'p',
        text: 'Esta sección no excluye responsabilidad por dolo, negligencia grave, incumplimientos legales u otros supuestos en los que la legislación aplicable prohíba limitar la responsabilidad.',
      },
      { type: 'h2', text: '11. Servicios y proveedores externos' },
      {
        type: 'p',
        text: 'Tell TV puede depender de proveedores tecnológicos externos para prestar determinadas funciones, incluyendo servicios de autenticación, almacenamiento, bases de datos, alojamiento y procesamiento.',
      },
      {
        type: 'p',
        text: 'Estos proveedores pueden estar sujetos a sus propios términos y políticas de privacidad.',
      },
      {
        type: 'p',
        text: 'El uso de sus servicios se regirá por las condiciones que correspondan.',
      },
      {
        type: 'p',
        text: 'La disponibilidad de Tell TV puede verse afectada por interrupciones o cambios en los servicios de dichos proveedores.',
      },
      {
        type: 'p',
        text: 'Tell TV no controla todas las operaciones internas de los proveedores externos, pero procurará utilizar sus servicios de acuerdo con las medidas de seguridad y privacidad aplicables.',
      },
      { type: 'h2', text: '12. Suspensión y terminación del servicio' },
      {
        type: 'p',
        text: 'Tell TV podrá suspender, restringir o finalizar el acceso a determinadas funciones o a la totalidad de la Plataforma cuando existan motivos técnicos, operativos, legales o de seguridad.',
      },
      {
        type: 'p',
        text: 'También podrá suspender o cerrar cuentas cuando existan incumplimientos de estos Términos o de las políticas de la Plataforma.',
      },
      {
        type: 'p',
        text: 'Cuando resulte razonable y no exista una necesidad urgente de actuar, Tell TV procurará informar al usuario y permitirle explicar su situación.',
      },
      {
        type: 'p',
        text: 'El usuario podrá dejar de utilizar Tell TV y solicitar la eliminación de su cuenta.',
      },
      {
        type: 'p',
        text: 'La finalización del acceso no elimina las obligaciones que, por su naturaleza, deban continuar vigentes, como las relacionadas con propiedad intelectual, responsabilidad por contenido, seguridad y obligaciones legales.',
      },
      { type: 'h2', text: '13. Protección de datos personales' },
      {
        type: 'p',
        text: 'El tratamiento de los datos personales se encuentra regulado en nuestra Política de Privacidad.',
      },
      {
        type: 'p',
        text: 'Al utilizar Tell TV, reconoces que es necesario tratar determinada información para crear y administrar tu cuenta, prestar el servicio, gestionar la programación, proteger la Plataforma y atender solicitudes.',
      },
      {
        type: 'p',
        text: 'Te recomendamos revisar nuestra Política de Privacidad para conocer qué información se recopila, cómo se utiliza, con quién puede compartirse y cuáles son tus opciones.',
      },
      { type: 'h2', text: '14. Comunicaciones y notificaciones' },
      {
        type: 'p',
        text: 'Tell TV podrá enviarte notificaciones relacionadas con:',
      },
      {
        type: 'ul',
        items: [
          'El estado de tu cuenta.',
          'La programación.',
          'Los turnos y reservas.',
          'Cambios importantes en el servicio.',
          'Actualizaciones de estos Términos.',
          'Seguridad y funcionamiento de la aplicación.',
        ],
      },
      {
        type: 'p',
        text: 'Las comunicaciones podrán realizarse mediante notificaciones dentro de la aplicación o los medios de contacto que estén habilitados.',
      },
      {
        type: 'p',
        text: 'El usuario es responsable de mantener actualizados los datos de contacto que proporcione.',
      },
      { type: 'h2', text: '15. Legislación aplicable y resolución de controversias' },
      {
        type: 'p',
        text: 'Estos Términos se interpretarán de acuerdo con la legislación aplicable de la República de Guatemala, sin perjuicio de las normas imperativas que puedan corresponder cuando el usuario se encuentre en otra jurisdicción.',
      },
      {
        type: 'p',
        text: 'Cuando surja una controversia relacionada con Tell TV, las partes procurarán resolverla mediante comunicación directa y de buena fe.',
      },
    ],
  },

  privacy: {
    id: 'privacy',
    menuTitle: 'Política de privacidad',
    documentTitle: 'POLÍTICA DE PRIVACIDAD DE TELL TV',
    lastUpdated: '29 de diciembre de 2026',
    blocks: [
      {
        type: 'meta',
        lines: [
          'Última actualización: 29 de diciembre de 2026',
          'Aplicable a partir del: 29 de diciembre de 2026',
        ],
      },
      { type: 'h2', text: '1. Bienvenido a Tell TV' },
      { type: 'p', text: 'Bienvenido a Tell TV.' },
      {
        type: 'p',
        text: 'Esta Política de Privacidad explica cómo Tell TV recopila, utiliza, almacena, protege, comparte y elimina la información personal de las personas que utilizan nuestra aplicación, nuestros servicios y las funcionalidades relacionadas con la plataforma.',
      },
      {
        type: 'p',
        text: 'En esta política, los términos «Tell TV», «nosotros», «nuestro» y «la plataforma» hacen referencia a los servicios de Tell TV.',
      },
      {
        type: 'p',
        text: 'Tell TV es una plataforma de programación audiovisual compartida que permite a los usuarios cargar videos para que sean incorporados a la programación y transmitidos durante los turnos correspondientes.',
      },
      {
        type: 'p',
        text: 'Nos comprometemos a respetar la privacidad de nuestros usuarios y a utilizar su información únicamente para las finalidades relacionadas con el funcionamiento, la seguridad, el mantenimiento y la mejora de nuestros servicios, así como para cumplir las obligaciones legales aplicables.',
      },
      {
        type: 'p',
        text: 'Esta política se aplica a todas las personas que utilizan Tell TV, independientemente de su ubicación, sin perjuicio de los derechos y protecciones adicionales que establezca la legislación de cada país.',
      },
      {
        type: 'p',
        text: 'Al utilizar Tell TV, usted reconoce que ha tenido la oportunidad de consultar esta Política de Privacidad.',
      },
      { type: 'h2', text: '2. Qué información recopilamos' },
      {
        type: 'p',
        text: 'Podemos recopilar diferentes categorías de información dependiendo de las funciones que utilice dentro de Tell TV.',
      },
      { type: 'h3', text: '2.1. Información que usted proporciona' },
      { type: 'p', text: 'Información de la cuenta' },
      {
        type: 'p',
        text: 'Cuando crea una cuenta o inicia sesión, podemos recopilar y tratar información necesaria para identificar y administrar su cuenta, como:',
      },
      {
        type: 'ul',
        items: [
          'Nombre de usuario.',
          'Identificador único de usuario.',
          'Dirección de correo electrónico, cuando corresponda.',
          'Información de autenticación necesaria para acceder a su cuenta.',
          'Información de perfil que usted decida proporcionar.',
          'Fecha de creación de la cuenta.',
          'Información relacionada con el estado de su cuenta.',
        ],
      },
      {
        type: 'p',
        text: 'Las credenciales de autenticación se gestionan mediante los servicios de autenticación correspondientes. Tell TV no necesita almacenar su contraseña en texto legible para permitirle iniciar sesión.',
      },
      { type: 'p', text: 'Contenido del usuario' },
      {
        type: 'p',
        text: 'Recopilamos los videos y demás materiales que usted carga voluntariamente a Tell TV para participar en la programación.',
      },
      { type: 'p', text: 'Esta información puede incluir:' },
      {
        type: 'ul',
        items: [
          'Archivos de video.',
          'Nombre o título del video, cuando corresponda.',
          'Formato y características técnicas del archivo.',
          'Fecha y hora de carga.',
          'Identificador del usuario que realizó la carga.',
          'Información necesaria para procesar y transmitir el contenido.',
          'Metadatos técnicos asociados al archivo.',
        ],
      },
      {
        type: 'p',
        text: 'Los videos se utilizan para las finalidades propias del servicio de programación de Tell TV.',
      },
      { type: 'p', text: 'Información relacionada con la programación' },
      {
        type: 'p',
        text: 'Podemos recopilar información relacionada con la participación de los usuarios en la programación, incluyendo:',
      },
      {
        type: 'ul',
        items: [
          'Solicitudes de turnos.',
          'Reservas y asignaciones de programación, cuando esta funcionalidad esté habilitada.',
          'Fecha y hora de los turnos.',
          'Estado de las solicitudes.',
          'Identificadores de los videos relacionados con la programación.',
          'Registros necesarios para evitar duplicaciones, errores o usos indebidos.',
        ],
      },
      { type: 'p', text: 'Comunicaciones y solicitudes' },
      {
        type: 'p',
        text: 'Si usted se comunica con Tell TV para solicitar asistencia, presentar una denuncia, reportar un problema o realizar una consulta, podemos recopilar la información que proporcione voluntariamente durante esa comunicación.',
      },
      { type: 'h3', text: '2.2. Información recopilada automáticamente' },
      {
        type: 'p',
        text: 'Cuando utiliza Tell TV, determinados sistemas pueden recopilar información técnica necesaria para el funcionamiento y la seguridad de la aplicación.',
      },
      { type: 'p', text: 'Esta información puede incluir:' },
      {
        type: 'ul',
        items: [
          'Dirección IP, cuando sea registrada por nuestros servicios o proveedores.',
          'Tipo y versión del sistema operativo.',
          'Modelo del dispositivo, cuando esté disponible.',
          'Versión de la aplicación.',
          'Información técnica de conexión.',
          'Fecha y hora de acceso.',
          'Registros de errores y fallos.',
          'Registros de autenticación.',
          'Información relacionada con la carga y procesamiento de videos.',
          'Eventos técnicos relacionados con el funcionamiento de la plataforma.',
        ],
      },
      {
        type: 'p',
        text: 'Esta información nos ayuda a detectar errores, prevenir accesos no autorizados y mantener la estabilidad de Tell TV.',
      },
      {
        type: 'p',
        text: 'No afirmamos recopilar información que no sea necesaria o que nuestros sistemas no obtengan realmente.',
      },
      { type: 'h3', text: '2.3. Información de ubicación' },
      {
        type: 'p',
        text: 'Tell TV no necesita conocer su ubicación GPS precisa para ofrecer las funciones principales de programación y transmisión de videos.',
      },
      {
        type: 'p',
        text: 'No solicitamos acceso a la ubicación precisa del dispositivo como requisito general para utilizar la aplicación.',
      },
      {
        type: 'p',
        text: 'Sin embargo, algunos proveedores de infraestructura pueden procesar información técnica, como direcciones IP, que eventualmente permita estimar una ubicación aproximada con fines de seguridad y funcionamiento.',
      },
      { type: 'h3', text: '2.4. Información de pagos' },
      {
        type: 'p',
        text: 'Actualmente, Tell TV no utiliza un sistema activo de compra de tokens ni un sistema de pagos integrado para reservar turnos.',
      },
      {
        type: 'p',
        text: 'Si en el futuro incorporamos pagos, compras u otras operaciones financieras, podremos recopilar la información estrictamente necesaria para procesar y verificar esas transacciones.',
      },
      {
        type: 'p',
        text: 'Cuando se incorporen proveedores de pagos externos, estos podrán tratar información financiera de acuerdo con sus propias políticas de privacidad y condiciones de servicio.',
      },
      {
        type: 'p',
        text: 'Cualquier modificación importante relacionada con pagos y tratamiento de datos será reflejada en esta política.',
      },
      { type: 'h3', text: '2.5. Información que no solicitamos como requisito general' },
      {
        type: 'p',
        text: 'Tell TV no necesita solicitar acceso a:',
      },
      {
        type: 'ul',
        items: [
          'La lista completa de contactos telefónicos.',
          'Las conversaciones privadas de otras aplicaciones.',
          'Las fotografías personales que no se seleccionen voluntariamente para una función de Tell TV.',
          'Los archivos personales que no se carguen a la plataforma.',
          'La ubicación GPS precisa como requisito general.',
          'Las contraseñas de otras plataformas.',
        ],
      },
      { type: 'h2', text: '3. Cómo utilizamos su información' },
      {
        type: 'p',
        text: 'Utilizamos la información recopilada para las siguientes finalidades:',
      },
      { type: 'h3', text: 'Funcionamiento de la plataforma' },
      {
        type: 'ul',
        items: [
          'Crear y administrar cuentas.',
          'Permitir el inicio y cierre de sesión.',
          'Identificar a los usuarios.',
          'Permitir la carga de videos.',
          'Procesar archivos audiovisuales.',
          'Organizar y mostrar la programación.',
          'Administrar las funcionalidades de los turnos.',
          'Mantener la continuidad del servicio.',
        ],
      },
      { type: 'h3', text: 'Seguridad y prevención de abusos' },
      {
        type: 'ul',
        items: [
          'Detectar actividades sospechosas.',
          'Prevenir accesos no autorizados.',
          'Evitar duplicaciones y operaciones indebidas.',
          'Investigar problemas técnicos.',
          'Identificar posibles infracciones de las normas de la comunidad.',
          'Proteger las cuentas y los sistemas de Tell TV.',
        ],
      },
      { type: 'h3', text: 'Moderación de contenido' },
      {
        type: 'p',
        text: 'Podemos revisar, analizar y procesar los videos que se cargan en Tell TV con el propósito de:',
      },
      {
        type: 'ul',
        items: [
          'Detectar contenido prohibido.',
          'Identificar posibles infracciones de derechos de autor.',
          'Prevenir contenido peligroso o contrario a las normas de la comunidad.',
          'Evaluar si un video cumple los requisitos para aparecer en la programación.',
        ],
      },
      {
        type: 'p',
        text: 'La revisión podrá realizarse mediante herramientas tecnológicas y, cuando corresponda, revisión humana.',
      },
      { type: 'h3', text: 'Mejora de nuestros servicios' },
      {
        type: 'p',
        text: 'Podemos utilizar información técnica y registros de funcionamiento para:',
      },
      {
        type: 'ul',
        items: [
          'Detectar errores.',
          'Mejorar la estabilidad.',
          'Optimizar la carga y reproducción de videos.',
          'Mejorar el rendimiento de la aplicación.',
          'Desarrollar nuevas funcionalidades.',
          'Resolver problemas reportados por los usuarios.',
        ],
      },
      { type: 'h3', text: 'Cumplimiento legal' },
      {
        type: 'p',
        text: 'Podemos utilizar información cuando sea necesario para cumplir obligaciones legales, atender requerimientos válidos de autoridades competentes, proteger nuestros derechos y gestionar reclamaciones.',
      },
      { type: 'h2', text: '4. Cómo compartimos su información' },
      {
        type: 'p',
        text: 'Tell TV no comercializa los datos personales de sus usuarios.',
      },
      {
        type: 'p',
        text: 'Sin embargo, podemos compartir información limitada con determinados proveedores y terceros cuando resulte necesario para prestar nuestros servicios.',
      },
      { type: 'h3', text: '4.1. Proveedores tecnológicos' },
      {
        type: 'p',
        text: 'Tell TV utiliza servicios tecnológicos externos para gestionar diferentes componentes de la plataforma.',
      },
      { type: 'p', text: 'Entre ellos se encuentran:' },
      { type: 'p', text: 'Firebase, de Google' },
      {
        type: 'p',
        text: 'Puede utilizarse para gestionar la autenticación de usuarios y los servicios relacionados con la administración de cuentas.',
      },
      { type: 'p', text: 'Supabase' },
      {
        type: 'p',
        text: 'Puede utilizarse para gestionar almacenamiento privado de videos, información de programación y servicios relacionados con el procesamiento de archivos.',
      },
      { type: 'p', text: 'Servicios de alojamiento y backend' },
      {
        type: 'p',
        text: 'Tell TV utiliza infraestructura de servidores y servicios backend, incluyendo componentes desarrollados con Node.js y Express, para ejecutar operaciones técnicas y coordinar funciones de la plataforma.',
      },
      { type: 'p', text: 'Google AdMob y Google User Messaging Platform (UMP)' },
      {
        type: 'p',
        text: 'En la aplicación Android nativa, Tell TV puede integrar Google AdMob para mostrar banners publicitarios a usuarios invitados y registrados elegibles (excluyendo la cuenta de administración y la consola privada), y Google UMP para solicitar y gestionar el consentimiento publicitario cuando resulte exigible por la legislación aplicable.',
      },
      {
        type: 'p',
        text: 'Estos proveedores pueden procesar identificadores técnicos, dirección IP aproximada, información del dispositivo y datos de diagnóstico o rendimiento publicitario conforme a sus propias políticas de privacidad y a las preferencias de consentimiento del usuario.',
      },
      {
        type: 'p',
        text: 'Su tratamiento de datos también puede estar sujeto a sus propias políticas y condiciones.',
      },
      { type: 'h3', text: '4.2. Autoridades y obligaciones legales' },
      { type: 'p', text: 'Podremos compartir información cuando:' },
      {
        type: 'ul',
        items: [
          'Exista una obligación legal.',
          'Una autoridad competente emita un requerimiento válido.',
          'Sea necesario investigar un posible fraude.',
          'Sea necesario proteger la seguridad de los usuarios.',
          'Debamos defender nuestros derechos legales.',
          'La divulgación esté permitida o exigida por la legislación aplicable.',
        ],
      },
      { type: 'h3', text: '4.3. Transferencias comerciales' },
      {
        type: 'p',
        text: 'Si Tell TV participa en una fusión, adquisición, reorganización o transferencia de activos, la información de los usuarios podría formar parte de dicha operación.',
      },
      {
        type: 'p',
        text: 'En esos casos, se adoptarán las medidas que correspondan para proteger la información y respetar los derechos de los usuarios conforme a la legislación aplicable.',
      },
      { type: 'h2', text: '5. Dónde almacenamos su información' },
      {
        type: 'p',
        text: 'La información de Tell TV puede almacenarse y procesarse mediante diferentes servicios tecnológicos y proveedores de infraestructura.',
      },
      {
        type: 'p',
        text: 'Dependiendo del servicio utilizado, los datos pueden encontrarse en servidores ubicados fuera de Guatemala.',
      },
      {
        type: 'p',
        text: 'Esto puede incluir infraestructura internacional utilizada por proveedores como Google y Supabase.',
      },
      {
        type: 'p',
        text: 'Tell TV procura utilizar configuraciones de seguridad y controles de acceso adecuados para proteger la información almacenada.',
      },
      {
        type: 'p',
        text: 'Los proveedores externos pueden tener sus propios centros de datos, ubicaciones de procesamiento y políticas de almacenamiento.',
      },
      { type: 'h2', text: '6. Tratamiento y eliminación de videos' },
      {
        type: 'p',
        text: 'La privacidad y el almacenamiento de los videos constituyen una parte importante del funcionamiento de Tell TV.',
      },
      {
        type: 'p',
        text: 'Nuestra plataforma está diseñada para utilizar videos destinados a una transmisión programada y temporal.',
      },
      { type: 'p', text: 'Por ello:' },
      {
        type: 'ul',
        items: [
          'Los videos se reciben y almacenan para preparar su reproducción.',
          'Se utilizan para la transmisión correspondiente.',
          'No se ofrecen como una biblioteca permanente de videos descargables.',
          'Tell TV no proporciona una función para que los espectadores descarguen o guarden los videos de otros usuarios.',
          'Los archivos deben eliminarse una vez que ya no sean necesarios para la finalidad de transmisión, conforme a los procedimientos técnicos de eliminación implementados.',
        ],
      },
      {
        type: 'p',
        text: 'Es posible que durante el procesamiento existan copias técnicas temporales necesarias para la reproducción o el funcionamiento del sistema.',
      },
      {
        type: 'p',
        text: 'La eliminación de un archivo de los sistemas principales no significa necesariamente que todas las copias de seguridad o registros técnicos desaparezcan instantáneamente.',
      },
      {
        type: 'p',
        text: 'En los casos en que exista una obligación legal, una investigación de seguridad o una reclamación legítima, Tell TV podrá conservar información limitada durante el tiempo necesario para atender dicha situación.',
      },
      { type: 'h2', text: '7. Sus derechos y opciones' },
      {
        type: 'p',
        text: 'Usted puede tener derechos sobre su información personal de acuerdo con la legislación aplicable.',
      },
      { type: 'p', text: 'Entre ellos pueden encontrarse:' },
      {
        type: 'ul',
        items: [
          'Conocer qué información personal tratamos.',
          'Solicitar acceso a sus datos.',
          'Solicitar la corrección de información incorrecta.',
          'Solicitar la actualización de sus datos.',
          'Solicitar la eliminación de su información cuando corresponda.',
          'Oponerse a determinados tratamientos cuando la legislación lo permita.',
          'Retirar un consentimiento previamente otorgado cuando corresponda.',
          'Presentar reclamaciones ante las autoridades competentes.',
        ],
      },
      { type: 'h3', text: '7.1. Eliminación de la cuenta' },
      {
        type: 'p',
        text: 'Los usuarios podrán solicitar la eliminación de su cuenta mediante los mecanismos habilitados por Tell TV o a través de los canales oficiales de contacto.',
      },
      {
        type: 'p',
        text: 'Cuando se procese una solicitud de eliminación, Tell TV realizará las acciones correspondientes para eliminar la información personal que ya no sea necesaria.',
      },
      { type: 'p', text: 'Esto podrá incluir:' },
      {
        type: 'ul',
        items: [
          'Información del perfil.',
          'Datos de identificación de la cuenta.',
          'Información asociada al usuario.',
          'Videos relacionados con la cuenta.',
          'Archivos almacenados en los servicios correspondientes.',
          'Registros relacionados que ya no tengan una finalidad legítima de conservación.',
        ],
      },
      {
        type: 'p',
        text: 'Cuando los datos estén distribuidos entre distintos sistemas, Tell TV procurará que la eliminación se aplique también a los sistemas donde se encuentren almacenados.',
      },
      {
        type: 'p',
        text: 'Podremos conservar información limitada cuando sea necesaria para cumplir obligaciones legales, resolver reclamaciones, prevenir fraudes o proteger la seguridad de la plataforma.',
      },
      {
        type: 'p',
        text: 'La conservación de estos datos deberá limitarse a la finalidad correspondiente y al tiempo necesario.',
      },
      { type: 'h2', text: '8. Seguridad de su información' },
      {
        type: 'p',
        text: 'Tell TV adopta medidas técnicas y organizativas destinadas a proteger los datos personales contra:',
      },
      {
        type: 'ul',
        items: [
          'Accesos no autorizados.',
          'Pérdida accidental.',
          'Alteración indebida.',
          'Divulgación no autorizada.',
          'Uso fraudulento.',
          'Destrucción indebida.',
        ],
      },
      {
        type: 'p',
        text: 'Entre las medidas de seguridad que pueden utilizarse se encuentran:',
      },
      {
        type: 'ul',
        items: [
          'Sistemas de autenticación.',
          'Controles de acceso.',
          'Almacenamiento privado de archivos.',
          'Reglas de seguridad de bases de datos.',
          'Protección de comunicaciones.',
          'Validaciones del lado del servidor.',
          'Supervisión de errores y actividad técnica.',
          'Restricción del acceso a información sensible.',
        ],
      },
      {
        type: 'p',
        text: 'Aunque trabajamos para mantener un nivel adecuado de seguridad, ningún sistema conectado a Internet puede garantizar una protección absoluta.',
      },
      {
        type: 'p',
        text: 'En caso de un incidente de seguridad que afecte a información personal, Tell TV adoptará las medidas que correspondan y realizará las notificaciones exigidas por la legislación aplicable.',
      },
      { type: 'h2', text: '9. Cuánto tiempo conservamos su información' },
      {
        type: 'p',
        text: 'Conservamos la información durante el tiempo necesario para cumplir las finalidades descritas en esta política.',
      },
      {
        type: 'p',
        text: 'Los períodos de conservación pueden variar según la categoría de información.',
      },
      { type: 'h3', text: 'Información de la cuenta' },
      {
        type: 'p',
        text: 'Se conserva mientras la cuenta permanezca activa y durante el tiempo adicional que resulte necesario para procesar solicitudes de eliminación, cumplir obligaciones legales o resolver reclamaciones.',
      },
      { type: 'h3', text: 'Videos' },
      {
        type: 'p',
        text: 'Se conservan durante el tiempo necesario para procesar y transmitir el contenido, de acuerdo con el funcionamiento de Tell TV y sus procedimientos de eliminación.',
      },
      { type: 'h3', text: 'Información de programación' },
      {
        type: 'p',
        text: 'Puede conservarse mientras resulte necesaria para administrar la programación, mantener la integridad de los registros y resolver problemas relacionados con los turnos.',
      },
      { type: 'h3', text: 'Registros técnicos y de seguridad' },
      {
        type: 'p',
        text: 'Pueden conservarse durante un período limitado para detectar incidentes, investigar accesos indebidos y mantener la seguridad de la plataforma.',
      },
      { type: 'h3', text: 'Información relacionada con reclamaciones' },
      {
        type: 'p',
        text: 'Podremos conservar determinados registros y pruebas cuando sean necesarios para atender denuncias de propiedad intelectual, investigaciones de seguridad u obligaciones legales.',
      },
      {
        type: 'p',
        text: 'Cuando la información deje de ser necesaria, se eliminará o se someterá a medidas de anonimización cuando corresponda.',
      },
      { type: 'h2', text: '10. Información relacionada con niños y adolescentes' },
      {
        type: 'p',
        text: 'Tell TV busca mantener un entorno seguro y respetuoso para sus usuarios.',
      },
      {
        type: 'p',
        text: 'La utilización de la plataforma está sujeta a los requisitos de edad establecidos en los Términos del Servicio y a la legislación aplicable.',
      },
      {
        type: 'p',
        text: 'Cuando corresponda, podremos adoptar medidas para verificar la edad de los usuarios y restringir el acceso a personas que no cumplan los requisitos establecidos.',
      },
      {
        type: 'p',
        text: 'Los padres o representantes legales que consideren que un menor ha proporcionado información personal de manera indebida podrán comunicarse con Tell TV para solicitar una revisión.',
      },
      {
        type: 'p',
        text: 'No solicitamos deliberadamente información personal de menores por encima de lo necesario para las funciones autorizadas de la plataforma.',
      },
      {
        type: 'p',
        text: 'Cuando la aplicación opera para audiencia mixta o cuando no se haya verificado la edad del usuario, las solicitudes publicitarias se configuran de forma conservadora (clasificación apta para público general, anuncios no personalizados por defecto y parámetros de protección para usuarios menores de la edad de consentimiento cuando corresponda). Tell TV no declara que el servicio sea exclusivo para adultos mientras no exista verificación de edad aplicable.',
      },
      { type: 'h2', text: '11. Servicios y enlaces de terceros' },
      {
        type: 'p',
        text: 'Tell TV puede depender de servicios externos para determinadas funciones técnicas.',
      },
      {
        type: 'p',
        text: 'Estos servicios pueden tener sus propias políticas de privacidad y condiciones de uso.',
      },
      {
        type: 'p',
        text: 'Entre los proveedores tecnológicos utilizados por Tell TV se encuentran:',
      },
      {
        type: 'ul',
        items: [
          'Google Firebase: https://firebase.google.com/support/privacy',
          'Google AdMob y publicidad de Google: https://policies.google.com/technologies/ads',
          'Google: https://policies.google.com/privacy',
          'Supabase: https://supabase.com/privacy',
        ],
      },
      {
        type: 'p',
        text: 'Tell TV no controla todas las prácticas de tratamiento de datos de estos proveedores.',
      },
      {
        type: 'p',
        text: 'Recomendamos consultar sus respectivas políticas de privacidad para obtener información adicional.',
      },
      { type: 'h2', text: '12. Privacidad de los videos transmitidos' },
      {
        type: 'p',
        text: 'Cuando un usuario carga un video para su transmisión, debe comprender que el contenido podrá ser visualizado por las personas que accedan a la programación de Tell TV.',
      },
      { type: 'p', text: 'Por lo tanto:' },
      {
        type: 'ul',
        items: [
          'No cargue información personal que no desee hacer pública.',
          'Evite incluir documentos personales, contraseñas o información financiera.',
          'No publique imágenes de terceros sin contar con los permisos correspondientes cuando sean necesarios.',
          'No utilice la plataforma para divulgar información privada de otras personas.',
        ],
      },
      {
        type: 'p',
        text: 'Aunque Tell TV no ofrezca una función de descarga de videos, no podemos garantizar que un espectador no realice una grabación externa de lo que aparece en su pantalla.',
      },
      { type: 'h2', text: '13. Cookies y tecnologías similares' },
      {
        type: 'p',
        text: 'Tell TV y sus proveedores tecnológicos podrán utilizar tecnologías técnicas de almacenamiento, identificadores o mecanismos similares cuando sean necesarios para el funcionamiento, autenticación, seguridad y mantenimiento de los servicios.',
      },
      {
        type: 'p',
        text: 'En la aplicación Android nativa, el SDK de Google Mobile Ads (AdMob) puede utilizar el identificador de publicidad de Android (AD_ID) y mecanismos técnicos equivalentes para la entrega, limitación de frecuencia, medición y prevención de fraude de anuncios. Cuando la legislación regional o las políticas de Google lo exijan, Tell TV solicita el consentimiento mediante Google UMP y ofrece un acceso a «Opciones de privacidad de anuncios» en la sección de Privacidad (o en la pantalla pública para invitados) para actualizar o retirar dicho consentimiento en cualquier momento.',
      },
      { type: 'h2', text: '14. Cambios en esta Política de Privacidad' },
      {
        type: 'p',
        text: 'Tell TV podrá actualizar esta Política de Privacidad cuando sea necesario debido a:',
      },
      {
        type: 'ul',
        items: [
          'Cambios en las funcionalidades de la aplicación.',
          'Incorporación de nuevos servicios.',
          'Cambios en los proveedores tecnológicos.',
          'Nuevos requisitos de seguridad.',
          'Modificaciones legales.',
          'Cambios en las prácticas de recopilación y tratamiento de información.',
        ],
      },
      {
        type: 'p',
        text: 'Cuando realicemos modificaciones, actualizaremos la fecha indicada al principio de este documento.',
      },
      {
        type: 'p',
        text: 'Si los cambios son importantes, podremos informar a los usuarios mediante una notificación dentro de la aplicación o a través de otros medios disponibles.',
      },
      {
        type: 'p',
        text: 'Cuando la legislación lo requiera, solicitaremos nuevamente el consentimiento correspondiente.',
      },
      { type: 'h2', text: '15. Legislación aplicable' },
      {
        type: 'p',
        text: 'Esta Política de Privacidad se interpretará conforme a la legislación aplicable en materia de privacidad, protección de datos personales, derechos de los consumidores y servicios digitales.',
      },
      {
        type: 'p',
        text: 'Tell TV tiene como país de referencia la República de Guatemala.',
      },
      {
        type: 'p',
        text: 'Cuando corresponda, también se respetarán las disposiciones legales aplicables de otros países en los que se utilicen nuestros servicios.',
      },
      { type: 'h2', text: '16. Contacto' },
      {
        type: 'p',
        text: 'Si tiene preguntas, comentarios, solicitudes o reclamaciones relacionadas con esta Política de Privacidad, puede comunicarse con Tell TV mediante nuestros canales oficiales.',
      },
      {
        type: 'ul',
        items: [
          'Plataforma: Tell TV',
          'País de referencia: Guatemala',
          'Correo electrónico de privacidad: delaguilacorptelltv@gmail.com',
        ],
      },
      {
        type: 'p',
        text: 'Nos esforzaremos por atender las solicitudes en un plazo razonable y conforme a los requisitos legales aplicables.',
      },
      {
        type: 'footer',
        title: 'TELL TV',
        tagline: 'Tu privacidad importa. Tu contenido es tuyo.',
        copyright: '© Tell TV. Todos los derechos reservados.',
      },
    ],
  },

  intellectual_property: {
    id: 'intellectual_property',
    menuTitle: 'Política de propiedad intelectual',
    documentTitle: 'POLÍTICA DE PROPIEDAD INTELECTUAL DE TELL TV',
    lastUpdated: '12 de diciembre de 2026',
    blocks: [
      {
        type: 'meta',
        lines: [
          'Última actualización: 12 de diciembre de 2026',
          'Aplicable a partir del: 12 de diciembre de 2026',
        ],
      },
      { type: 'h2', text: 'Nuestro compromiso con la propiedad intelectual' },
      {
        type: 'p',
        text: 'Tell TV respeta los derechos de propiedad intelectual de todas las personas, creadores, empresas y titulares de derechos.',
      },
      {
        type: 'p',
        text: 'Nuestra plataforma requiere que todos los usuarios respeten los derechos de autor, las marcas registradas y cualquier otro derecho de propiedad intelectual de terceros.',
      },
      {
        type: 'p',
        text: 'No está permitido utilizar Tell TV para publicar, transmitir o distribuir contenido que infrinja los derechos de otra persona sin contar con la autorización correspondiente o sin que exista una excepción legal que permita dicho uso.',
      },
      {
        type: 'p',
        text: 'Esta política se aplica a todos los videos, imágenes, nombres, logotipos y demás materiales que los usuarios publiquen o utilicen dentro de Tell TV.',
      },
      { type: 'h2', text: 'Derechos de autor' },
      {
        type: 'p',
        text: 'Los derechos de autor protegen las obras originales creadas por una persona o entidad. Entre ellas se encuentran:',
      },
      {
        type: 'ul',
        items: [
          'Videos y producciones audiovisuales.',
          'Música, canciones y grabaciones de sonido.',
          'Fotografías e ilustraciones.',
          'Animaciones y producciones digitales.',
          'Obras artísticas y audiovisuales.',
          'Otros materiales originales protegidos por la legislación aplicable.',
        ],
      },
      {
        type: 'p',
        text: 'En Tell TV, cada usuario es responsable de asegurarse de que tiene los derechos, permisos o autorizaciones necesarios para publicar y transmitir el contenido que sube a la plataforma.',
      },
      {
        type: 'p',
        text: 'El hecho de que un video esté disponible públicamente en Internet, redes sociales u otras plataformas no significa que cualquier persona pueda utilizarlo libremente.',
      },
      { type: 'h2', text: 'Infracciones de derechos de autor' },
      {
        type: 'p',
        text: 'Está prohibido publicar o transmitir contenido protegido por derechos de autor cuando no se cuenta con autorización del titular ni existe una excepción legal aplicable.',
      },
      {
        type: 'p',
        text: 'Algunos ejemplos de contenido que podría infringir estos derechos son:',
      },
      {
        type: 'ul',
        items: [
          'Videos descargados de otras plataformas y publicados sin autorización.',
          'Películas, series o fragmentos audiovisuales protegidos.',
          'Videos musicales o canciones utilizadas sin los permisos necesarios.',
          'Grabaciones pertenecientes a otros creadores.',
          'Contenido de terceros presentado como creación propia.',
          'Material protegido que se reproduce o transmite sin autorización.',
        ],
      },
      {
        type: 'p',
        text: 'No obstante, reconocemos que determinadas legislaciones contemplan excepciones y limitaciones a los derechos de autor, como ciertos usos para crítica, comentario, reseña, cita, parodia u otros fines legalmente permitidos.',
      },
      {
        type: 'p',
        text: 'Cada caso deberá evaluarse según la legislación aplicable y sus circunstancias particulares.',
      },
      { type: 'h2', text: 'Responsabilidad sobre los videos publicados' },
      {
        type: 'p',
        text: 'El usuario que sube un video a Tell TV es responsable del contenido que proporciona a la plataforma.',
      },
      { type: 'p', text: 'Al publicar un video, el usuario declara que:' },
      {
        type: 'ul',
        items: [
          'Es el creador o titular legítimo del contenido, o cuenta con los permisos necesarios para utilizarlo.',
          'Tiene autorización para permitir su transmisión dentro de Tell TV.',
          'El contenido no infringe los derechos de autor, marcas comerciales ni otros derechos de terceros.',
          'No está utilizando contenido ajeno de manera ilegal.',
          'La publicación cumple con los Términos del Servicio y las Normas de la Comunidad de Tell TV.',
        ],
      },
      {
        type: 'p',
        text: 'Tell TV no adquiere la propiedad de los videos publicados por sus usuarios.',
      },
      { type: 'h2', text: 'Licencia de uso otorgada a Tell TV' },
      {
        type: 'p',
        text: 'Al subir un video, el usuario concede a Tell TV una licencia limitada, no exclusiva, gratuita y necesaria para:',
      },
      {
        type: 'ul',
        items: [
          'Recibir y almacenar temporalmente el video.',
          'Procesar y preparar el archivo para su reproducción.',
          'Mostrarlo dentro de la programación correspondiente.',
          'Transmitirlo a los espectadores durante el turno asignado.',
          'Realizar controles técnicos y de moderación.',
          'Aplicar las medidas necesarias para cumplir esta política.',
        ],
      },
      {
        type: 'p',
        text: 'Esta autorización se limita a las funciones y servicios de Tell TV.',
      },
      {
        type: 'p',
        text: 'La licencia no supone una transferencia de propiedad intelectual ni concede a Tell TV derechos para comercializar, vender o explotar independientemente el contenido del usuario.',
      },
      {
        type: 'p',
        text: 'Una vez finalizada la transmisión, Tell TV aplicará su política de eliminación de videos temporales, conforme a sus procedimientos de almacenamiento y conservación de datos.',
      },
      { type: 'h2', text: 'Eliminación de contenido y suspensión de cuentas' },
      {
        type: 'p',
        text: 'Tell TV podrá retirar, bloquear o impedir la transmisión de cualquier video cuando:',
      },
      {
        type: 'ul',
        items: [
          'Exista una denuncia razonable de infracción de derechos de autor.',
          'Se identifique contenido que aparentemente utiliza obras ajenas sin autorización.',
          'El usuario no pueda demostrar que tiene los derechos necesarios cuando resulte razonable solicitarlo.',
          'Exista una orden o requerimiento legal válido.',
          'Se detecte una infracción de esta política o de los Términos del Servicio.',
        ],
      },
      {
        type: 'p',
        text: 'Dependiendo de la gravedad de la infracción, Tell TV podrá aplicar las siguientes medidas:',
      },
      {
        type: 'ul',
        items: [
          'Rechazar el video antes de su publicación.',
          'Retirar el video de la programación.',
          'Suspender temporalmente la posibilidad de subir videos.',
          'Suspender temporalmente o restringir determinadas funciones de la cuenta.',
          'Bloquear permanentemente la cuenta en casos graves o de infracciones reiteradas.',
        ],
      },
      {
        type: 'p',
        text: 'Tell TV también podrá impedir la creación de nuevas cuentas cuando exista una razón legítima relacionada con infracciones graves o reiteradas, respetando la legislación aplicable.',
      },
      { type: 'h2', text: 'Política de infractores reincidentes' },
      {
        type: 'p',
        text: 'Tell TV podrá adoptar medidas contra los usuarios que infrinjan repetidamente los derechos de propiedad intelectual de terceros.',
      },
      { type: 'p', text: 'Cuando corresponda, podremos considerar:' },
      {
        type: 'ul',
        items: [
          'El número de infracciones confirmadas.',
          'La gravedad de cada infracción.',
          'Los antecedentes del usuario.',
          'La existencia de advertencias anteriores.',
          'La cooperación del usuario durante la revisión.',
        ],
      },
      {
        type: 'p',
        text: 'Las infracciones graves podrán dar lugar a la suspensión o cancelación inmediata de una cuenta, según las circunstancias y la legislación aplicable.',
      },
      { type: 'h2', text: 'Información para los titulares de derechos' },
      { type: 'h3', text: 'Denuncia de infracción de derechos de autor' },
      {
        type: 'p',
        text: 'Si eres propietario de una obra protegida por derechos de autor y consideras que un usuario de Tell TV está utilizando tu contenido sin autorización, puedes presentar una denuncia ante nuestro equipo.',
      },
      {
        type: 'p',
        text: 'Para facilitar la investigación, la denuncia deberá incluir:',
      },
      {
        type: 'ul',
        items: [
          'Nombre completo del titular de los derechos o de su representante autorizado.',
          'Información de contacto.',
          'Identificación de la obra protegida.',
          'Descripción del contenido presuntamente infractor.',
          'Información que permita identificar el video o la cuenta involucrada.',
          'Explicación de por qué consideras que existe una infracción.',
          'Declaración de que la información proporcionada es verídica y de que actúas de buena fe.',
          'Documentación o pruebas disponibles que respalden la reclamación.',
        ],
      },
      {
        type: 'p',
        text: 'Tell TV podrá solicitar información adicional cuando sea necesario para evaluar la denuncia.',
      },
      {
        type: 'p',
        text: 'Podremos contactar al usuario denunciado para solicitar explicaciones o pruebas de autorización.',
      },
      {
        type: 'p',
        text: 'En determinados casos, podremos comunicarle al usuario información de la denuncia cuando resulte necesario para tramitarla, respetando la legislación de protección de datos.',
      },
      { type: 'h3', text: 'Denuncias falsas o fraudulentas' },
      {
        type: 'p',
        text: 'Los usuarios y titulares de derechos deben proporcionar información veraz al presentar denuncias.',
      },
      {
        type: 'p',
        text: 'No se permite utilizar el sistema de reclamaciones de Tell TV para:',
      },
      {
        type: 'ul',
        items: [
          'Presentar denuncias falsas deliberadamente.',
          'Perjudicar a otros usuarios mediante reclamaciones fraudulentas.',
          'Solicitar la eliminación de contenido por motivos personales ajenos a una infracción.',
          'Suplantar la identidad de un titular de derechos.',
          'Presentar documentación falsa o manipulada.',
        ],
      },
      {
        type: 'p',
        text: 'Tell TV podrá rechazar las denuncias que carezcan de información suficiente o que presenten indicios de falsedad.',
      },
      {
        type: 'p',
        text: 'Las personas que presenten reclamaciones fraudulentas podrán asumir las responsabilidades que establezca la legislación aplicable.',
      },
      { type: 'h2', text: 'Información para los usuarios: apelaciones' },
      {
        type: 'p',
        text: 'Si un video ha sido rechazado, retirado o bloqueado por una posible infracción de propiedad intelectual y consideras que la decisión fue incorrecta, puedes solicitar una revisión.',
      },
      { type: 'p', text: 'Podrás presentar una apelación proporcionando:' },
      {
        type: 'ul',
        items: [
          'Tu nombre de usuario.',
          'Identificación del video afectado, si está disponible.',
          'Explicación de por qué consideras que la decisión fue incorrecta.',
          'Autorizaciones, licencias o documentos que acrediten tus derechos.',
          'Cualquier otra prueba relevante.',
        ],
      },
      {
        type: 'p',
        text: 'Tell TV revisará la información proporcionada y podrá solicitar documentación adicional.',
      },
      {
        type: 'p',
        text: 'Si se determina que el contenido no infringía derechos de terceros, podremos reconsiderar la decisión cuando técnicamente y legalmente sea posible.',
      },
      {
        type: 'p',
        text: 'La presentación de una apelación no garantiza la restauración del contenido ni la recuperación de un turno de programación que ya haya finalizado.',
      },
      { type: 'h2', text: 'Marcas registradas' },
      {
        type: 'p',
        text: 'Una marca registrada puede consistir en un nombre, logotipo, símbolo, diseño, eslogan u otro elemento que permita identificar los productos o servicios de una empresa o persona.',
      },
      {
        type: 'p',
        text: 'Tell TV respeta los derechos de los propietarios de marcas comerciales.',
      },
      {
        type: 'p',
        text: 'No está permitido utilizar marcas ajenas de manera que pueda generar confusión sobre la propiedad, patrocinio, autorización o afiliación de un contenido con una empresa o titular de marca.',
      },
      { type: 'p', text: 'Algunos ejemplos de posibles infracciones son:' },
      {
        type: 'ul',
        items: [
          'Utilizar el logotipo de una empresa para aparentar una asociación inexistente.',
          'Presentar productos falsificados como auténticos.',
          'Utilizar marcas comerciales para engañar a los espectadores.',
          'Suplantar la identidad de una empresa o titular de marca.',
        ],
      },
      {
        type: 'p',
        text: 'El uso legítimo de una marca para realizar comentarios, críticas, reseñas, comparaciones o referencias informativas podrá estar permitido cuando no infrinja los derechos del titular ni genere confusión.',
      },
      { type: 'h3', text: 'Denuncias por infracción de marcas registradas' },
      {
        type: 'p',
        text: 'Si consideras que un usuario está utilizando tu marca registrada de manera indebida dentro de Tell TV, puedes presentar una denuncia.',
      },
      { type: 'p', text: 'La solicitud deberá incluir:' },
      {
        type: 'ul',
        items: [
          'Identificación del titular de la marca.',
          'Información de contacto.',
          'Nombre y número de registro de la marca, cuando corresponda.',
          'País o territorio de registro.',
          'Identificación del contenido presuntamente infractor.',
          'Explicación de la posible infracción.',
          'Documentación que acredite la titularidad o representación autorizada.',
        ],
      },
      {
        type: 'p',
        text: 'Tell TV podrá revisar la reclamación y aplicar las medidas correspondientes.',
      },
      {
        type: 'p',
        text: 'Los usuarios afectados podrán solicitar una revisión de la decisión mediante el procedimiento de apelación.',
      },
      { type: 'h2', text: 'Contenido temporal y transmisión en Tell TV' },
      {
        type: 'p',
        text: 'Tell TV funciona mediante una programación compartida en la que los usuarios pueden subir videos para que sean transmitidos durante los turnos correspondientes.',
      },
      { type: 'p', text: 'Por las características de este servicio:' },
      {
        type: 'ul',
        items: [
          'Los videos se utilizan para su transmisión dentro de la programación de Tell TV.',
          'La publicación no concede al usuario derechos sobre la programación general de la plataforma.',
          'Los videos están sujetos a controles de seguridad y moderación.',
          'La transmisión de un video no significa que Tell TV certifique que el usuario posee todos los derechos sobre su contenido.',
          'Los videos se gestionan como contenido temporal y se eliminan conforme al funcionamiento del servicio.',
          'Tell TV no ofrece una función para descargar o guardar los videos de otros usuarios desde la aplicación.',
          'La eliminación de un video de la programación no impide que Tell TV conserve, cuando sea legalmente necesario, información limitada relacionada con una denuncia, una investigación de seguridad o una obligación legal.',
        ],
      },
      { type: 'h2', text: 'Alcance de la responsabilidad de Tell TV' },
      {
        type: 'p',
        text: 'Tell TV proporciona una plataforma tecnológica para que los usuarios publiquen y transmitan sus propios contenidos.',
      },
      {
        type: 'p',
        text: 'Cada usuario conserva la responsabilidad sobre los derechos y autorizaciones del material que proporciona.',
      },
      {
        type: 'p',
        text: 'Tell TV no garantiza que todos los usuarios sean titulares legítimos de los videos que publican.',
      },
      {
        type: 'p',
        text: 'Cuando recibamos una denuncia suficientemente fundamentada o detectemos una posible infracción, podremos adoptar medidas de revisión, restricción o eliminación de acuerdo con esta política y la legislación aplicable.',
      },
      {
        type: 'p',
        text: 'Tell TV no actúa como tribunal ni tiene autoridad para resolver definitivamente disputas privadas sobre la titularidad de derechos.',
      },
      {
        type: 'p',
        text: 'Las partes involucradas podrán acudir a los mecanismos legales o judiciales correspondientes.',
      },
      { type: 'h2', text: 'Legislación aplicable' },
      {
        type: 'p',
        text: 'Esta política deberá interpretarse de conformidad con la legislación aplicable en materia de propiedad intelectual, derechos de autor, marcas registradas y protección de datos.',
      },
      {
        type: 'p',
        text: 'En particular, se tendrán en cuenta las disposiciones legales vigentes de la República de Guatemala y, cuando corresponda, las normas de otros países aplicables a los usuarios, titulares de derechos o servicios involucrados.',
      },
      {
        type: 'p',
        text: 'Si tienes dudas sobre la legalidad de un contenido, recomendamos buscar asesoramiento de un profesional del derecho especializado en propiedad intelectual.',
      },
      { type: 'h2', text: 'Modificaciones de esta política' },
      {
        type: 'p',
        text: 'Tell TV podrá actualizar esta Política de Propiedad Intelectual cuando sea necesario para reflejar cambios en sus servicios, procedimientos, medidas de seguridad o requisitos legales.',
      },
      {
        type: 'p',
        text: 'Las modificaciones se publicarán en los canales oficiales de Tell TV.',
      },
      {
        type: 'p',
        text: 'Cuando los cambios sean importantes, podremos informar a los usuarios mediante la aplicación u otros medios de comunicación disponibles.',
      },
      {
        type: 'p',
        text: 'El uso continuado de Tell TV después de la entrada en vigor de las modificaciones estará sujeto a las condiciones legalmente aplicables.',
      },
      { type: 'h2', text: 'Contacto y presentación de denuncias' },
      {
        type: 'p',
        text: 'Para presentar denuncias de propiedad intelectual, solicitar revisiones o comunicar posibles infracciones, los titulares de derechos y usuarios podrán utilizar los canales oficiales de contacto de Tell TV.',
      },
      {
        type: 'ul',
        items: [
          'Plataforma: Tell TV',
          'País de referencia: Guatemala',
          'Correo de la empresa: delaguilacorptelltv@gmail.com',
        ],
      },
      {
        type: 'footer',
        title: 'TELL TV',
        tagline:
          'Todos tienen un espacio en la programación. Todos deben respetar los derechos de los demás.',
        copyright: '© Tell TV. Todos los derechos reservados.',
      },
    ],
  },
};

export const LEGAL_POLICY_LIST: LegalPolicyDocument[] = [
  LEGAL_POLICIES.terms,
  LEGAL_POLICIES.privacy,
  LEGAL_POLICIES.intellectual_property,
];
