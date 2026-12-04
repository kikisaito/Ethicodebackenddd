# Catálogo versionado de normativas

La fuente pública es `src/catalog/norms.ts`, incluida por TypeScript en el build. No hay seed, consulta externa ni lectura de `norm`/`norm_scope` durante las consultas del catálogo. Las tablas y sus datos anteriores se conservan. El servidor sigue usando la base para sus otras funciones y para resolver una cookie de sesión cuando se envía; la biblioteca no exige sesión.

## Actualización

1. Revisar la fuente oficial HTTPS, su versión, vigencia y alcance. Editar título y resumen educativo sin convertir recomendaciones en obligaciones legales.
2. Conservar el UUID de una ficha existente. Para otra ficha, generar un UUID una sola vez y guardarlo literalmente. Para retirarla, mantenerla con `status: 'archived'`; no reutilizar su ID.
3. Actualizar `reviewedAt` solo tras revisar realmente la fuente, con el instante de revisión ISO 8601 y zona UTC. No usar la fecha de despliegue ni la de publicación como sustituto.
4. Definir las parejas de `scopes` por relevancia educativa. No implican aplicabilidad jurídica automática ni una lista exhaustiva de destinatarios. El helper `scopesFor` cubre ambos tipos de proyecto para los roles indicados; para una selección específica, escribir las parejas explícitas.
5. Ejecutar `npm run test:norms` y `npm run build`, revisar el diff y desplegar. Las fichas se incorporan sin intervención administrativa ni migración de base.

Listado y detalle mantienen su contrato. El orden es UUID ascendente; los filtros usan AND y una misma pareja de scopes. Búsqueda literal sin distinguir mayúsculas. Los errores de validación siguen siendo 422; ficha inexistente o archivada, 404.

## Fuentes revisadas el 4 de diciembre de 2026

| Ficha | Naturaleza y verificación | Fuente oficial |
|---|---|---|
| LFPDPPP | Ley mexicana. El PDF se identifica como texto vigente, nueva ley del 20-03-2025 y última reforma 14-11-2025. Se reutiliza el enlace que ya existía en las pruebas y guía del repositorio; no había una ficha editorial completa ni un UUID fijo. | [Cámara de Diputados](https://www.diputados.gob.mx/LeyesBiblio/pdf/LFPDPPP.pdf) |
| LFDA | Ley mexicana. PDF vigente con última reforma 14-05-2026; capítulo IV sobre programas y bases de datos, artículos 101 y siguientes. | [Cámara de Diputados](https://www.diputados.gob.mx/LeyesBiblio/pdf/LFDA.pdf) |
| SSDF 1.1 | Recomendaciones técnicas. La página del proyecto NIST identifica SP 800-218 versión 1.1 como final y describe sus cuatro grupos de prácticas. La página individual de la publicación falló en la herramienta de consulta; se verificó y enlazó la página oficial del proyecto. | [NIST SSDF](https://csrc.nist.gov/Projects/ssdf) |
| WCAG 2.2 | Estándar técnico, Recomendación W3C. Se revisó el documento publicado el 12-12-2024, sus criterios y estado como Recomendación. No se atribuye obligatoriedad general en México. | [W3C](https://www.w3.org/TR/WCAG22/) |
| AI RMF 1.0 | Marco voluntario. La página NIST ofrece 1.0 y declara que está en revisión; no se afirma que exista una versión final posterior. | [NIST AI RMF](https://www.nist.gov/itl/ai-risk-management-framework) |

La fecha de revisión registra esta comprobación editorial, no garantiza que las fuentes no cambien posteriormente. No se incluyeron fichas con títulos o fuentes sin verificar. El catálogo inicial no pretende cubrir toda la legislación mexicana ni determinar obligaciones sectoriales de un proyecto concreto.

## Frontend y escrituras anteriores

El lector público no requiere cambios de rutas ni tipos. Retirar controles de creación, edición y archivo; las escrituras administrativas devuelven 409 `NORM_CATALOG_READ_ONLY` para administradores autorizados. Se mantienen los controles de sesión, rol, Origin y CSRF. Los IDs de registros anteriores de BD no se mapean automáticamente: recargar el listado y descartar referencias antiguas que devuelvan 404.

Los resúmenes identifican si se trata de una ley, un estándar o recomendaciones sin agregar campos al contrato. Mostrar esa distinción y no presentar todas las fichas como leyes obligatorias.

## Pruebas

`test/norms.test.ts` usa una base PGlite recién creada y comprueba listado y detalle sin usuarios ni normativas, búsqueda, filtros individuales y AND por pareja exacta, paginación, validaciones, ausencia de resultados, UUID inexistente, archivo y escrituras bloqueadas. Una ficha de prueba con parejas cruzadas evita que una implementación incorrecta pase por usar solo productos cartesianos. Se verifica que los registros antiguos permanezcan intactos y no aparezcan en el catálogo público.

La suite histórica `test/api.test.ts` tiene un bloqueo previo en su preparación: espera `/admin/legal-documents`, pero el módulo administrativo no está registrado en `src/app.ts`. Este cambio no lo registra ni modifica documentos legales, consentimientos, cuentas o roles.
