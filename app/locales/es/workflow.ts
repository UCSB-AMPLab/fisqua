/**
 * Spanish translations — workflow namespace
 *
 * This locale namespace carries the Spanish strings for the
 * volume's segmentation — the four status labels (sin comenzar, en
 * curso, segmentado, aprobado) and the action labels that move a
 * volume's segmentation task.
 *
 * @version v0.12.0
 */
export default {
  status: {
    unstarted: "Sin comenzar",
    in_progress: "En curso",
    segmented: "Segmentado",
    approved: "Aprobado",
  },
  action: {
    assign: "Asignar",
    approve: "Aprobar",
    send_back: "Rechazar",
    submit_for_review: "Enviar para revisión",
  },
  dialog: {
    confirm_assign: "Asignar volumen",
    confirm_unassign: "Desasignar volumen",
    confirm_approve: "Aprobar volumen",
    confirm_send_back: "Rechazar volumen",
    submit_title: "Enviar para revisión",
    submit_body: "¿Enviar <strong>{{volumeName}}</strong> para revisión? No podrás editarlo hasta que te lo devuelvan.",
    submit_confirm: "Enviar para revisión",
    send_back_title: "Rechazar",
    send_back_body: "Indica qué necesita corrección en <strong>{{volumeName}}</strong>:",
    send_back_placeholder: "Describe los problemas que necesitan corrección...",
    send_back_min_chars: "Mínimo {{min}} caracteres ({{current}}/{{min}})",
    send_back_confirm: "Rechazar",
  },
} as const;

// @version v0.12.0
