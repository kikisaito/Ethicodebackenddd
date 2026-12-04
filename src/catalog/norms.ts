export const TECHNICAL_ROLES = ['backend', 'data_ai', 'architecture'] as const;
export const PROJECT_TYPES = ['cloud_microservices', 'monolith'] as const;

export type Norm = {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly officialUrl: string;
  readonly reviewedAt: string;
  readonly status: 'active' | 'archived';
  readonly scopes: readonly {
    readonly technicalRole: typeof TECHNICAL_ROLES[number];
    readonly projectType: typeof PROJECT_TYPES[number];
  }[];
};

const scopesFor = (...roles: typeof TECHNICAL_ROLES[number][]): Norm['scopes'] =>
  roles.flatMap((technicalRole) => PROJECT_TYPES.map((projectType) => ({ technicalRole, projectType })));

// Revisión editorial real; no es la fecha de publicación ni se renueva al arrancar.
// Scopes = relevancia educativa, no determinación de aplicabilidad jurídica.
// Mantener los UUID al actualizar o archivar fichas. Véase docs/NORMATIVAS.md.
export const NORM_CATALOG: readonly Norm[] = [
  {
    id: 'b65e2900-4f4c-4c71-852a-6491f559e001',
    title: 'Ley Federal de Protección de Datos Personales en Posesión de los Particulares (LFPDPPP)',
    summary: 'Ley mexicana sobre el tratamiento de datos personales por particulares, con las excepciones previstas en su artículo 1. Para software que trate esos datos, estudiar finalidades, consentimiento y sus excepciones, medidas de seguridad y derechos ARCO. El tipo de arquitectura no determina por sí solo su aplicación. Texto vigente consultado: nueva ley de 2025, última reforma indicada 14-11-2025.',
    officialUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LFPDPPP.pdf',
    reviewedAt: '2026-12-04T15:36:53.000Z',
    status: 'active',
    scopes: scopesFor('backend', 'data_ai', 'architecture'),
  },
  {
    id: 'b65e2900-4f4c-4c71-852a-6491f559e002',
    title: 'Ley Federal del Derecho de Autor (LFDA)',
    summary: 'Ley mexicana que protege obras y regula derechos de autor. Su capítulo sobre programas de computación y bases de datos permite estudiar protección del código, titularidad, licencias y límites de uso. Las condiciones de cada licencia y las excepciones legales requieren revisión específica; no todo dato queda protegido como obra. Texto vigente consultado: última reforma indicada 14-05-2026.',
    officialUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LFDA.pdf',
    reviewedAt: '2026-12-04T15:36:53.000Z',
    status: 'active',
    scopes: scopesFor('backend', 'data_ai', 'architecture'),
  },
  {
    id: 'b65e2900-4f4c-4c71-852a-6491f559e003',
    title: 'NIST SP 800-218 — Secure Software Development Framework (SSDF) 1.1',
    summary: 'Recomendaciones técnicas de NIST para incorporar seguridad al ciclo de desarrollo: preparar la organización, proteger el software, producir software seguro y responder a vulnerabilidades. La página oficial identifica la versión 1.1 como publicación final. Referencia educativa para equipos de desarrollo; no es una ley mexicana ni genera por sí sola obligaciones para todos los proyectos en México.',
    officialUrl: 'https://csrc.nist.gov/Projects/ssdf',
    reviewedAt: '2026-12-04T15:37:59.830Z',
    status: 'active',
    scopes: scopesFor('backend', 'data_ai', 'architecture'),
  },
  {
    id: 'b65e2900-4f4c-4c71-852a-6491f559e004',
    title: 'Web Content Accessibility Guidelines (WCAG) 2.2',
    summary: 'Estándar técnico de accesibilidad web publicado como Recomendación W3C. Define criterios comprobables para contenido perceptible, operable, comprensible y robusto. Orienta decisiones de arquitectura de aplicaciones web y sus requisitos de accesibilidad. No es una ley mexicana; una exigencia concreta de conformidad depende de la normativa o contrato aplicable. Se revisó la Recomendación del 12-12-2024.',
    officialUrl: 'https://www.w3.org/TR/WCAG22/',
    reviewedAt: '2026-12-04T15:36:53.000Z',
    status: 'active',
    scopes: scopesFor('architecture'),
  },
  {
    id: 'b65e2900-4f4c-4c71-852a-6491f559e005',
    title: 'NIST Artificial Intelligence Risk Management Framework (AI RMF) 1.0',
    summary: 'Marco voluntario de NIST para gestionar riesgos de sistemas de inteligencia artificial durante su diseño, desarrollo, uso y evaluación. Útil para equipos de datos e IA y arquitectura que integren estos sistemas. No es una ley mexicana ni una certificación. La página oficial mantiene disponible AI RMF 1.0 y avisa que está en revisión; no se presenta un borrador como versión final.',
    officialUrl: 'https://www.nist.gov/itl/ai-risk-management-framework',
    reviewedAt: '2026-12-04T15:36:53.000Z',
    status: 'active',
    scopes: scopesFor('data_ai', 'architecture'),
  },
];
