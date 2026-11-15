const strings = {
  en: {
    onboardingScanningNote: "Safety scanning: PNPtv automatically scans posts, photos, videos and direct messages for illegal or dangerous content. No human reads your messages unless our system flags something or another member reports it.",

    // Policy update modal (existing members)
    policyUpdateTitle: "We've updated our Terms and Privacy Policy",
    policyUpdateBody: "To keep the community safe, PNPtv now uses automated AI scanning on posts, photos, videos and direct messages. No human reads your messages unless our system flags something as potentially dangerous or illegal, or another member reports it.",
    policyUpdateCheckbox: "I accept the updated Terms and Conditions and Privacy Policy.",
    policyUpdateAccept: "Accept and continue",
    policyUpdateSaving: "Saving…",
    policyUpdateTerms: "Terms and Conditions",
    policyUpdatePrivacy: "Privacy Policy",
    policyUpdateError: "Couldn't save. Please try again.",

    // Face match consent prompt
    faceMatchPromptTitle: "Enable face recognition for safer uploads",
    faceMatchPromptBody: "PNPtv can optionally verify your face before publishing photos and videos to protect your identity and prevent impersonation.",
    faceMatchPromptOptional: "This is completely optional. You can upload content without it.",
    faceMatchReadPolicy: "Read our privacy policy",
    faceMatchAllow: "Enable face recognition",
    faceMatchNotNow: "Not now",
    faceMatchAllowed: "Face recognition enabled. Your uploads are now protected.",
    faceMatchSaveError: "Couldn't save your preference. Please try again.",

    // Creator notice after an upload is held for pre-publication review
    reviewNoticeTitle: "Sent for review",
    reviewNoticeBody: "Our team reviews creator and paid content before it goes live. It will appear once approved, and we'll notify you.",

    // Public removal request form (/takedown)
    takedownTitle: "Request removal of content",
    takedownIntro: "Anyone who appears in content on PNPtv can ask us to remove it — no account needed.",
    takedownKindLabel: "What kind of request is this?",
    takedownKindNcii: "Intimate image or video of me shared without my consent (including AI-generated or altered images) — removed within 48 hours",
    takedownKindComplaint: "Other removal request or complaint — resolved within 7 business days",
    takedownName: "Your full name",
    takedownEmail: "Your email",
    takedownUrls: "Link(s) to the content on PNPtv — one per line",
    takedownDescription: "Describe the content and why it should be removed (optional)",
    takedownDepicted: "I am the person shown in this content (or authorized to act for them).",
    takedownGoodFaith: "I state in good faith that this intimate image or video was published without my consent.",
    takedownSignature: "Type your full name as your electronic signature",
    takedownSubmit: "Send request",
    takedownSending: "Sending…",
    takedownDone: "Request received. We'll act on it by",
    takedownDoneEmail: "We'll contact you at the email you provided.",
    takedownError: "Couldn't send your request. Check the fields and try again, or email legal@pnptv.app.",
    takedownCsam: "If the content involves a minor, also report it immediately to the NCMEC CyberTipline:",
  },
  es: {
    onboardingScanningNote: "Análisis de seguridad: PNPtv analiza automáticamente publicaciones, fotos, videos y mensajes directos en busca de contenido ilegal o peligroso. Ninguna persona lee tus mensajes, salvo que nuestro sistema marque algo o que otro miembro lo reporte.",

    policyUpdateTitle: "Actualizamos nuestros Términos y Política de Privacidad",
    policyUpdateBody: "Para mantener segura la comunidad, PNPtv ahora usa análisis automatizado con IA en publicaciones, fotos, videos y mensajes directos. Ninguna persona lee tus mensajes, salvo que nuestro sistema marque algo como potencialmente peligroso o ilegal, o que otro miembro lo reporte.",
    policyUpdateCheckbox: "Acepto los Términos y Condiciones y la Política de Privacidad actualizados.",
    policyUpdateAccept: "Aceptar y continuar",
    policyUpdateSaving: "Guardando…",
    policyUpdateTerms: "Términos y Condiciones",
    policyUpdatePrivacy: "Política de Privacidad",
    policyUpdateError: "No pudimos guardar. Inténtalo de nuevo.",

    faceMatchPromptTitle: "Activa el reconocimiento facial para subidas más seguras",
    faceMatchPromptBody: "PNPtv puede verificar tu rostro antes de publicar fotos y videos para proteger tu identidad y evitar suplantaciones.",
    faceMatchPromptOptional: "Es completamente opcional. Puedes subir contenido sin activarlo.",
    faceMatchReadPolicy: "Lee nuestra política de privacidad",
    faceMatchAllow: "Activar reconocimiento facial",
    faceMatchNotNow: "Ahora no",
    faceMatchAllowed: "Reconocimiento facial activado. Tus subidas ahora están protegidas.",
    faceMatchSaveError: "No pudimos guardar tu preferencia. Inténtalo de nuevo.",

    reviewNoticeTitle: "Enviado a revisión",
    reviewNoticeBody: "Nuestro equipo revisa el contenido de creadores y de pago antes de publicarlo. Aparecerá cuando sea aprobado y te avisaremos.",

    takedownTitle: "Solicitar la eliminación de contenido",
    takedownIntro: "Cualquier persona que aparezca en contenido de PNPtv puede pedirnos que lo eliminemos; no necesitas una cuenta.",
    takedownKindLabel: "¿Qué tipo de solicitud es?",
    takedownKindNcii: "Imagen o video íntimo mío publicado sin mi consentimiento (incluidas imágenes generadas o alteradas con IA): se elimina en 48 horas",
    takedownKindComplaint: "Otra solicitud de eliminación o queja: se resuelve en 7 días hábiles",
    takedownName: "Tu nombre completo",
    takedownEmail: "Tu correo electrónico",
    takedownUrls: "Enlace(s) al contenido en PNPtv, uno por línea",
    takedownDescription: "Describe el contenido y por qué debe eliminarse (opcional)",
    takedownDepicted: "Soy la persona que aparece en este contenido (o estoy autorizado para actuar en su nombre).",
    takedownGoodFaith: "Declaro de buena fe que esta imagen o video íntimo se publicó sin mi consentimiento.",
    takedownSignature: "Escribe tu nombre completo como firma electrónica",
    takedownSubmit: "Enviar solicitud",
    takedownSending: "Enviando…",
    takedownDone: "Recibimos tu solicitud. Actuaremos antes del",
    takedownDoneEmail: "Te contactaremos al correo que indicaste.",
    takedownError: "No pudimos enviar tu solicitud. Revisa los campos e inténtalo de nuevo, o escribe a legal@pnptv.app.",
    takedownCsam: "Si el contenido involucra a un menor, repórtalo también de inmediato al CyberTipline de NCMEC:",
  },
} as const;

export type SafetyStrings = typeof strings.en;
export { strings as safety };
