/// Tests for Issue #2183: slice failover and standby selection coverage.
///
/// `slice_failover` and `slice_failover_helpers` were not referenced by any
/// test. These tests exercise the standby-selection rule, the quorum threshold
/// guarantee, and the boundaries of each helper.
#[cfg(test)]
mod tests_issue_2183 {
    use crate::slice_failover::{BackupAttestor, FailoverState, Reason};
    use crate::slice_failover_helpers::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::{Address, Env};

    fn backup(
        env: &Env,
        id: u64,
        primary: &Address,
        backup_address: &Address,
        priority: u32,
        active: bool,
    ) -> BackupAttestor {
        BackupAttestor {
            id,
            primary_attestor: primary.clone(),
            backup_address: backup_address.clone(),
            priority,
            active,
            created_at: env.ledger().timestamp(),
        }
    }

    // ── Standby selection ────────────────────────────────────────────────────

    #[test]
    fn standby_selection_picks_lowest_priority_value() {
        let env = Env::default();
        let primary = Address::generate(&env);
        let low = Address::generate(&env);
        let high = Address::generate(&env);
        let backups = [
            backup(&env, 1, &primary, &high, 5, true),
            backup(&env, 2, &primary, &low, 1, true),
        ];

        let chosen = select_standby(&backups, &[primary]).expect("a standby exists");
        assert_eq!(chosen.id, 2);
        assert_eq!(chosen.backup_address, low);
    }

    #[test]
    fn standby_selection_breaks_priority_ties_by_lowest_id() {
        let env = Env::default();
        let primary = Address::generate(&env);
        let first = Address::generate(&env);
        let second = Address::generate(&env);
        let backups = [
            backup(&env, 9, &primary, &first, 2, true),
            backup(&env, 4, &primary, &second, 2, true),
        ];

        let chosen = select_standby(&backups, &[primary]).expect("a standby exists");
        assert_eq!(chosen.id, 4);
    }

    #[test]
    fn standby_selection_skips_inactive_backups() {
        let env = Env::default();
        let primary = Address::generate(&env);
        let inactive = Address::generate(&env);
        let active = Address::generate(&env);
        let backups = [
            backup(&env, 1, &primary, &inactive, 0, false),
            backup(&env, 2, &primary, &active, 3, true),
        ];

        let chosen = select_standby(&backups, &[primary]).expect("a standby exists");
        assert_eq!(chosen.backup_address, active);
    }

    #[test]
    fn standby_selection_ignores_backups_for_available_primaries() {
        let env = Env::default();
        let unavailable_primary = Address::generate(&env);
        let healthy_primary = Address::generate(&env);
        let standby = Address::generate(&env);
        let backups = [backup(&env, 1, &healthy_primary, &standby, 0, true)];

        assert!(select_standby(&backups, &[unavailable_primary]).is_none());
    }

    #[test]
    fn standby_selection_rejects_standby_that_is_also_unavailable() {
        let env = Env::default();
        let primary = Address::generate(&env);
        let also_down = Address::generate(&env);
        let healthy = Address::generate(&env);
        let backups = [
            backup(&env, 1, &primary, &also_down, 0, true),
            backup(&env, 2, &primary, &healthy, 1, true),
        ];

        let chosen = select_standby(&backups, &[primary, also_down]).expect("a standby exists");
        assert_eq!(chosen.backup_address, healthy);
    }

    #[test]
    fn standby_selection_returns_none_without_candidates() {
        let env = Env::default();
        let primary = Address::generate(&env);
        let backups: [BackupAttestor; 0] = [];

        assert!(select_standby(&backups, &[primary]).is_none());
    }

    // ── Quorum threshold ─────────────────────────────────────────────────────

    #[test]
    fn failover_with_one_standby_per_unavailable_member_keeps_quorum() {
        // 5 members, 2 down, 2 standbys activated: still 5 active.
        assert_eq!(active_members_after_failover(5, 2, 2), 5);
        assert!(failover_preserves_quorum(5, 2, 2, 5));
    }

    #[test]
    fn failover_without_standbys_reduces_active_members() {
        // 5 members, 2 down, no standby: only 3 active.
        assert_eq!(active_members_after_failover(5, 2, 0), 3);
        assert!(!failover_preserves_quorum(5, 2, 0, 4));
        assert!(failover_preserves_quorum(5, 2, 0, 3));
    }

    #[test]
    fn standbys_beyond_unavailable_count_do_not_inflate_quorum() {
        // Only one member is down, so at most one standby can replace it.
        assert_eq!(active_members_after_failover(5, 1, 5), 5);
        assert_eq!(active_members_after_failover(5, 0, 3), 5);
    }

    #[test]
    fn failover_never_reports_more_members_than_exist() {
        assert_eq!(active_members_after_failover(3, 0, 0), 3);
        assert_eq!(active_members_after_failover(0, 0, 0), 0);
    }

    #[test]
    fn quorum_check_at_exact_threshold_passes_and_one_below_fails() {
        // 4 members, 1 down, 0 standbys -> 3 active.
        assert!(failover_preserves_quorum(4, 1, 0, 3));
        assert!(!failover_preserves_quorum(4, 1, 0, 4));
    }

    // ── Helper boundaries ────────────────────────────────────────────────────

    #[test]
    fn trigger_fires_exactly_at_threshold() {
        assert!(!should_trigger_failover(1, 2));
        assert!(should_trigger_failover(2, 2));
        assert!(should_trigger_failover(3, 2));
        assert!(!should_trigger_failover(0, 1));
    }

    #[test]
    fn health_score_boundaries() {
        assert_eq!(calculate_health_score(0, 0), 100);
        assert_eq!(calculate_health_score(0, 4), 0);
        assert_eq!(calculate_health_score(3, 4), 75);
        assert_eq!(calculate_health_score(4, 4), 100);
        assert_eq!(calculate_health_score(1, 3), 33);
    }

    #[test]
    fn recovery_priority_changes_at_bucket_edges() {
        assert_eq!(get_recovery_priority(0), 1);
        assert_eq!(get_recovery_priority(1), 2);
        assert_eq!(get_recovery_priority(2), 2);
        assert_eq!(get_recovery_priority(3), 3);
        assert_eq!(get_recovery_priority(5), 3);
        assert_eq!(get_recovery_priority(6), 4);
    }

    #[test]
    fn critical_failover_requires_strictly_more_than_half_down() {
        // Exactly 50% down is not critical.
        assert!(!is_critical_failover(1, 2));
        assert!(is_critical_failover(2, 3));
        assert!(!is_critical_failover(0, 0));
        assert!(!is_critical_failover(2, 4));
        assert!(is_critical_failover(3, 4));
    }

    #[test]
    fn recovery_time_has_a_floor_of_fifty_ms() {
        assert_eq!(estimate_recovery_time(0, 0), 50);
        assert_eq!(estimate_recovery_time(1, 0), 100);
        assert_eq!(estimate_recovery_time(2, 0), 200);
        // base == reduction hits the floor rather than returning 0.
        assert_eq!(estimate_recovery_time(1, 5), 50);
        assert_eq!(estimate_recovery_time(3, 2), 260);
        assert_eq!(estimate_recovery_time(10, 100), 50);
    }

    #[test]
    fn transition_state_follows_the_documented_path() {
        assert_eq!(
            transition_state(FailoverState::Healthy, Reason::AttestorUnavailable),
            FailoverState::DegradedMode
        );
        assert_eq!(
            transition_state(FailoverState::DegradedMode, Reason::ThresholdExceeded),
            FailoverState::FailoverActive
        );
        assert_eq!(
            transition_state(FailoverState::FailoverActive, Reason::AutoRecovery),
            FailoverState::Recovering
        );
        assert_eq!(
            transition_state(FailoverState::FailoverActive, Reason::ManualRecovery),
            FailoverState::Recovering
        );
        assert_eq!(
            transition_state(FailoverState::Recovering, Reason::HealthCheckPassed),
            FailoverState::Healthy
        );
    }

    #[test]
    fn transition_state_ignores_unrelated_triggers() {
        assert_eq!(
            transition_state(FailoverState::Healthy, Reason::ThresholdExceeded),
            FailoverState::Healthy
        );
        assert_eq!(
            transition_state(FailoverState::Recovering, Reason::AttestorUnavailable),
            FailoverState::Recovering
        );
    }

    #[test]
    fn backup_configuration_requires_at_least_one_backup_per_primary() {
        assert!(validate_backup_configuration(0, 0));
        assert!(validate_backup_configuration(2, 2));
        assert!(!validate_backup_configuration(2, 1));
    }

    #[test]
    fn state_transition_record_keeps_its_fields() {
        let record = create_state_transition(
            FailoverState::Healthy,
            FailoverState::DegradedMode,
            Reason::AttestorUnavailable,
            42,
        );
        assert_eq!(record.from_state, FailoverState::Healthy);
        assert_eq!(record.to_state, FailoverState::DegradedMode);
        assert_eq!(record.reason, Reason::AttestorUnavailable);
        assert_eq!(record.timestamp, 42);
    }
}
