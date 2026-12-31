use super::*;
use crate::ModelsManagerConfig;
use codex_prompts::render_model_instructions;
use codex_protocol::config_types::Personality;
use codex_protocol::openai_models::ApprovalMessages;
use codex_protocol::openai_models::AppsMessages;
use codex_protocol::openai_models::AutoReviewMessages;
use codex_protocol::openai_models::CollaborationModeMessages;
use codex_protocol::openai_models::ConfirmationPolicies;
use codex_protocol::openai_models::GranularApprovalMessages;
use codex_protocol::openai_models::GuardianV2ModelConfig;
use codex_protocol::openai_models::ModelTokenBudgetConfig;
use codex_protocol::openai_models::MultiAgentMessages;
use codex_protocol::openai_models::MultiAgentModeMessages;
use codex_protocol::openai_models::MultiAgentRoleMessages;
use codex_protocol::openai_models::MultiAgentToolMessages;
use codex_protocol::openai_models::PermissionMessages;
use codex_protocol::openai_models::ToolMessage;
use codex_protocol::openai_models::ToolMessages;
use pretty_assertions::assert_eq;

fn config_with_personality(personality: Option<Personality>) -> ModelsManagerConfig {
    ModelsManagerConfig {
        personality,
        ..Default::default()
    }
}

#[test]
fn base_instruction_override_is_literal_and_preserves_catalog_messages() {
    let override_instructions = "override {{ personality }}\n# Personality\nKeep me";
    let persistent_instructions = "Follow up on the active task.";
    let async_message_description = "Catalog async message description.";
    let mut model = model_info_from_slug("unknown-model");
    let approvals = ApprovalMessages {
        on_request: Some("user approvals".into()),
        on_request_auto_review: Some("auto approvals".into()),
        never: Some("never approvals".into()),
        unless_trusted: Some("unless-trusted approvals".into()),
        granular: Some(GranularApprovalMessages {
            intro: Some("Catalog: {{ policy }}".into()),
            prompted_categories: Some("Allowed: {{ categories }}".into()),
            rejected_categories: Some("Denied: {{ categories }}".into()),
        }),
        ..Default::default()
    };
    let collaboration_modes = CollaborationModeMessages {
        initial: Some("initial instructions".into()),
        default: Some("default instructions".into()),
        plan: Some("plan instructions".into()),
    };
    let auto_review = AutoReviewMessages {
        deny_threshold_basis_points: None,
        policy: Some("review policy".into()),
        policy_template: Some("review policy template".into()),
        node_repl_policy: None,
        rejection_instructions: Some("rejection instructions".into()),
        timeout_instructions: Some("".into()),
    };
    let permissions = PermissionMessages {
        danger_full_access: Some("danger".into()),
        workspace_write: Some("".into()),
        read_only: None,
        approved_prefixes: None,
        ..PermissionMessages::default()
    };
    let multi_agent = MultiAgentMessages {
        role: Some(MultiAgentRoleMessages {
            root: Some("root base".into()),
            subagent: Some("subagent base".into()),
        }),
        mode: Some(MultiAgentModeMessages {
            explicit: Some("explicit mode".into()),
            proactive: Some("proactive mode".into()),
            hint_text: Some("mode hint".into()),
        }),
    };
    let token_budget = ModelTokenBudgetConfig {
        enabled: false,
        use_history_notes_extension: false,
        history_notes_tools_in_code_mode: false,
        history_notes_api_version: None,
        reminder_threshold_tokens: 128,
        reminder_message_template: "budget reminder".into(),
        guidance_message: "budget guidance".into(),
        auto_compact_fallback_prompt: "compact prompt".into(),
        auto_compact_fallback_buffer_tokens: 64,
    };
    let guardian_v2 = GuardianV2ModelConfig {
        classifier_instructions: Some("Guardian experiment".into()),
        ..Default::default()
    };
    let confirmation_policies = ConfirmationPolicies {
        browser_use: Some("# Browser policy\n\n{{literal_markdown}}\n".into()),
        computer_use: Some("  # Native policy\r\n\n${native_markdown}\n".into()),
    };
    let mut messages = ModelMessages {
        apps: Some(AppsMessages {
            usage_instructions: Some("Catalog Apps instructions.".into()),
        }),
        plugins: None,
        async_compaction: None,
        content_filter_guidance: None,
        persistent_instructions: Some(persistent_instructions.into()),
        persistent_turn_budget: None,
        persistent_cost_budget: None,
        tools: Some(ToolMessages {
            send_user_message_async: Some(ToolMessage {
                description: Some(async_message_description.into()),
                ..Default::default()
            }),
            multi_agent: Some(MultiAgentToolMessages {
                spawn_agent: Some(ToolMessage {
                    description: Some("Catalog spawn description.".into()),
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ..Default::default()
        }),
        instructions_template: Some("template".into()),
        approvals: Some(approvals),
        collaboration_modes: Some(collaboration_modes),
        auto_review: Some(auto_review),
        permissions: Some(permissions),
        multi_agent: Some(multi_agent),
        token_budget: Some(token_budget),
        confirmation_policies: Some(confirmation_policies),
        guardian_v2: Some(guardian_v2),
        intelligent_ui_instructions: None,
    };
    model.model_messages = Some(messages.clone());
    let config = ModelsManagerConfig {
        base_instructions: Some(override_instructions.to_string()),
        personality: Some(Personality::None),
        ..Default::default()
    };

    let updated = with_config_overrides(model, &config);

    messages.instructions_template = Some(override_instructions.into());
    assert_eq!(updated.model_messages, Some(messages));
    assert_eq!(render_model_instructions(&updated), override_instructions);
}

#[test]
fn personality_none_strips_catalog_instruction_sources_through_the_next_h1() {
    let config = config_with_personality(Some(Personality::None));
    for (instructions, expected) in [
        (
            "Intro\n\n# Personality\n\nRemove me\n\n## Writing Style\n\nRemove me too\n\n# Safety\n\nKeep me",
            "Intro\n\n# Safety\n\nKeep me",
        ),
        ("Intro\n\n# Personality\n\nRemove me", "Intro\n\n"),
        (
            "Intro\n\n## Personality\n\nKeep me",
            "Intro\n\n## Personality\n\nKeep me",
        ),
        (
            "Intro\n\n# Personality \n\nKeep me",
            "Intro\n\n# Personality \n\nKeep me",
        ),
        (
            "Intro\r\n\r\n# Personality\r\n\r\nRemove me\r\n\r\n## Writing Style\r\n\r\nRemove me too\r\n\r\n# General\r\n\r\nKeep me",
            "Intro\r\n\r\n# General\r\n\r\nKeep me",
        ),
    ] {
        let mut messages = ModelMessages {
            instructions_template: Some(instructions.into()),
            persistent_instructions: Some("".into()),
            tools: Some(ToolMessages {
                send_user_message_async: Some(ToolMessage {
                    description: Some("".into()),
                    ..Default::default()
                }),
                multi_agent: Some(MultiAgentToolMessages {
                    spawn_agent: Some(ToolMessage {
                        description: Some("".into()),
                        ..Default::default()
                    }),
                    ..Default::default()
                }),
                ..Default::default()
            }),
            approvals: Some(ApprovalMessages {
                on_request: Some("user approvals".into()),
                on_request_auto_review: None,
                never: None,
                unless_trusted: None,
                granular: None,
                ..Default::default()
            }),
            ..Default::default()
        };
        let mut model = model_info_from_slug("unknown-model");
        model.model_messages = Some(messages.clone());

        let updated = with_config_overrides(model, &config);

        messages.instructions_template = Some(expected.into());
        assert_eq!(updated.model_messages, Some(messages));
    }
}

#[test]
fn baked_personality_section_is_preserved_without_explicit_none() {
    let instructions = "Intro\n# Personality\nKeep me\n# General\nKeep me too";
    let configs = [
        config_with_personality(/*personality*/ None),
        config_with_personality(Some(Personality::Friendly)),
        config_with_personality(Some(Personality::Pragmatic)),
    ];

    for config in configs {
        let mut model = model_info_from_slug("unknown-model");
        model
            .model_messages
            .as_mut()
            .expect("fallback model messages")
            .instructions_template = Some(instructions.into());

        assert_eq!(
            render_model_instructions(&with_config_overrides(model, &config)),
            instructions
        );
    }
}

#[test]
fn explicit_empty_base_instructions_stay_empty_with_personality_none() {
    let mut model = model_info_from_slug("unknown-model");
    model
        .model_messages
        .as_mut()
        .expect("fallback model messages")
        .instructions_template = Some("Intro\n# Personality\nRemove me".into());
    let config = ModelsManagerConfig {
        base_instructions: Some(String::new()),
        personality: Some(Personality::None),
        ..Default::default()
    };

    let updated = with_config_overrides(model, &config);

    assert_eq!(
        updated
            .model_messages
            .as_ref()
            .and_then(|messages| messages.instructions_template.as_deref()),
        Some("")
    );
    assert_eq!(render_model_instructions(&updated), "");
}

#[test]
fn unknown_model_uses_builtin_instruction_template() {
    let model = model_info_from_slug("unknown-model");

    assert_eq!(render_model_instructions(&model), BASE_INSTRUCTIONS);
}

#[test]
fn model_context_window_override_clamps_to_max_context_window() {
    let mut model = model_info_from_slug("unknown-model");
    model.context_window = Some(273_000);
    model.max_context_window = Some(400_000);
    let config = ModelsManagerConfig {
        model_context_window: Some(500_000),
        ..Default::default()
    };

    let updated = with_config_overrides(model.clone(), &config);
    let mut expected = model;
    expected.context_window = Some(400_000);

    assert_eq!(updated, expected);
}

#[test]
fn model_context_window_uses_model_value_without_override() {
    let mut model = model_info_from_slug("unknown-model");
    model.context_window = Some(273_000);
    model.max_context_window = Some(400_000);
    let config = ModelsManagerConfig::default();

    let updated = with_config_overrides(model.clone(), &config);

    assert_eq!(updated, model);
}

#[test]
fn gateway_declared_modalities_override_the_image_default() {
    let text_only = model_info_for_gateway_model(
        "deepseek",
        "DeepSeek",
        Some(128_000),
        Some(&["text".to_string()]),
        None,
    );
    assert_eq!(text_only.input_modalities, vec![InputModality::Text]);
    assert_eq!(text_only.context_window, Some(128_000));

    let vision = model_info_for_gateway_model(
        "vlm",
        "VLM",
        None,
        Some(&["text".to_string(), "image".to_string()]),
        None,
    );
    assert_eq!(
        vision.input_modalities,
        vec![InputModality::Text, InputModality::Image]
    );

    let undeclared = model_info_for_gateway_model("x", "x", None, None, None);
    assert_eq!(undeclared.input_modalities, default_input_modalities());
}

#[test]
fn gateway_models_offer_the_reasoning_ladder() {
    let info = model_info_for_gateway_model(
        "DeepSeek-V4.1-Flash-1017",
        "DeepSeek V4.1 Flash",
        Some(131_072),
        None,
        None,
    );
    let levels: Vec<&str> = info
        .supported_reasoning_levels
        .iter()
        .map(|preset| preset.effort.as_str())
        .collect();
    assert_eq!(
        levels,
        vec!["none", "minimal", "low", "medium", "high", "xhigh", "max"]
    );
    assert_eq!(info.default_reasoning_level, Some(ReasoningEffort::Medium));
    // The summary parameter is still not sent: the gateway takes the effort
    // itself, not OpenAI's `reasoning.summary`.
    assert!(!info.supports_reasoning_summary_parameter);
}

#[test]
fn a_gateway_level_list_wins_and_every_other_gateway_model_gets_the_ladder() {
    let declared = ["low".to_string(), "high".to_string()];
    let info = model_info_for_gateway_model("mystery", "Mystery", None, None, Some(&declared));
    let levels: Vec<&str> = info
        .supported_reasoning_levels
        .iter()
        .map(|preset| preset.effort.as_str())
        .collect();
    assert_eq!(levels, vec!["low", "high"]);
    // No `medium` among them: start in the middle of what is on offer.
    assert_eq!(info.default_reasoning_level, Some(ReasoningEffort::High));

    // A model the gateway does not describe still gets the dial: the gateway
    // honours `reasoning_effort` for it too.
    let plain = model_info_for_gateway_model("Qwen3.6-35B-A3B", "Qwen", None, None, None);
    assert_eq!(plain.supported_reasoning_levels.len(), 7);
    assert_eq!(plain.default_reasoning_level, Some(ReasoningEffort::Medium));
}

#[test]
fn self_hosted_models_offer_the_ladder_only_for_deepseek_v4() {
    let (default, levels) = self_hosted_reasoning_ladder("gpt-4o");
    assert!(levels.is_empty());
    assert_eq!(default, None);
    let (default, levels) = self_hosted_reasoning_ladder("deepseek-ai/DeepSeek-V4-Flash");
    assert_eq!(levels.len(), 7);
    assert_eq!(default, Some(ReasoningEffort::Medium));
}
