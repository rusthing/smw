//! 可选：在 SMW_TEST_MIGRATION_DATABASE_URL 指向的全新空库验证 sqlx 迁移。

#[tokio::test]
async fn migrations_apply_and_are_idempotent() {
    let Ok(url) = std::env::var("SMW_TEST_MIGRATION_DATABASE_URL") else {
        eprintln!("未设置 SMW_TEST_MIGRATION_DATABASE_URL：跳过 sqlx 迁移测试");
        return;
    };
    sqlx::any::install_default_drivers();
    let pool = sqlx::AnyPool::connect(&url).await.expect("连接迁移测试库");
    sqlx::migrate!("../smw-svr/migrations/pgsql")
        .run(&pool)
        .await
        .expect("首次迁移失败");
    sqlx::migrate!("../smw-svr/migrations/pgsql")
        .run(&pool)
        .await
        .expect("重复执行迁移应无操作");
    let applied: i64 =
        sqlx::query_scalar("select count(*) from _sqlx_migrations where success = true")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        applied, 4,
        "核心基线、补偿状态、授权表和容量索引迁移都应成功"
    );
    let tables: i64 = sqlx::query_scalar("select count(*) from information_schema.tables where table_schema='public' and table_name like 'smw\\_%'")
        .fetch_one(&pool).await.unwrap();
    assert_eq!(tables, 16);
    pool.close().await;
}
