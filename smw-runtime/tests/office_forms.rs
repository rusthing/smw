//! 办公三张单据：定义必须自身校验通过，且办理表单真的能拦住空单据。
//!
//! 本文件不依赖数据库，`include_str!` 直接读前端示例，保证“示例即契约”。

use serde_json::{Value, json};
use smw_core::form::validate_submission;
use smw_core::model::{ProcessDefinition, TaskDefinition};

const LEAVE: &str = include_str!("../../smw-web/src/examples/leave-request.json");
const EXPENSE: &str = include_str!("../../smw-web/src/examples/expense-request.json");
const PURCHASE: &str = include_str!("../../smw-web/src/examples/purchase-request.json");

fn definition(raw: &str) -> ProcessDefinition {
    let definition: ProcessDefinition = serde_json::from_str(raw).expect("示例 JSON 必须符合 DSL");
    let validation = smw_core::validate(&definition);
    assert!(validation.valid, "定义校验失败: {:?}", validation.errors);
    definition
}

fn task<'a>(definition: &'a ProcessDefinition, id: &str) -> &'a TaskDefinition {
    definition
        .tasks
        .iter()
        .find(|task| task.id == id)
        .unwrap_or_else(|| panic!("任务 {id} 不存在"))
}

fn form(definition: &ProcessDefinition, task_id: &str) -> Value {
    task(definition, task_id)
        .form_schema
        .clone()
        .unwrap_or_else(|| panic!("任务 {task_id} 必须声明 form_schema"))
}

#[test]
fn three_office_documents_are_valid_and_carry_forms() {
    for raw in [LEAVE, EXPENSE, PURCHASE] {
        let definition = definition(raw);
        assert!(
            definition.input_schema.is_some(),
            "{} 必须有发起表单",
            definition.process_key
        );
        for task in &definition.tasks {
            assert!(
                task.form_schema.is_some(),
                "{} 的 {} 缺少办理表单",
                definition.process_key,
                task.id
            );
        }
    }
}

#[test]
fn expense_claim_rejects_incomplete_submission_and_blank_review() {
    let definition = definition(EXPENSE);

    let missing_lines = json!({
        "employee_id": "employee-demo",
        "expense_type": "travel",
        "total_amount": 860.5,
        "invoice_date": "2026-12-01"
    });
    assert!(
        smw_core::input::validate_input(definition.input_schema.as_ref(), &missing_lines).is_err(),
        "报销单缺费用明细必须被拒"
    );

    let empty_lines = json!({
        "employee_id": "employee-demo",
        "expense_type": "travel",
        "total_amount": 860.5,
        "invoice_date": "2026-12-01",
        "lines": []
    });
    assert!(
        smw_core::input::validate_input(definition.input_schema.as_ref(), &empty_lines).is_err(),
        "空的费用明细必须被拒"
    );

    let valid = json!({
        "employee_id": "employee-demo",
        "expense_type": "travel",
        "total_amount": 860.5,
        "invoice_date": "2026-12-01",
        "lines": [{ "item": "高铁票", "amount": 860.5 }]
    });
    assert!(
        smw_core::input::validate_input(definition.input_schema.as_ref(), &valid).is_ok(),
        "合法报销单应通过: {valid}"
    );

    let review = form(&definition, "finance_review_task");
    let blank = json!({ "decision": "approve", "approved_amount": 0, "invoice_count": 0, "opinion": "   " });
    assert!(
        validate_submission(Some(&review), &blank).is_ok(),
        "核定金额与发票张数填 0 是有效值，不应被当成未填"
    );

    let missing = json!({ "decision": "approve", "opinion": "票已收" });
    let violations = validate_submission(Some(&review), &missing).unwrap_err();
    assert!(
        violations
            .iter()
            .any(|violation| violation.message.contains("缺少必填字段")),
        "财务复核缺核定金额必须被拒: {violations:?}"
    );

    let smuggled = json!({
        "decision": "approve", "approved_amount": 800, "invoice_count": 1, "paid_by": "张三"
    });
    assert!(
        validate_submission(Some(&review), &smuggled).is_err(),
        "未声明字段不得混入单据"
    );
}

#[test]
fn purchase_review_requires_supplier_and_real_date() {
    let definition = definition(PURCHASE);

    let bad_date = json!({
        "applicant_id": "employee-demo",
        "item_name": "工业扫码枪",
        "quantity": 2,
        "budget_amount": 3200,
        "needed_by": "2026-02-30"
    });
    assert!(
        smw_core::input::validate_input(definition.input_schema.as_ref(), &bad_date).is_err(),
        "不存在的日期必须被拒"
    );

    let zero_quantity = json!({
        "applicant_id": "employee-demo",
        "item_name": "工业扫码枪",
        "quantity": 0,
        "budget_amount": 3200,
        "needed_by": "2026-12-31"
    });
    assert!(
        smw_core::input::validate_input(definition.input_schema.as_ref(), &zero_quantity).is_err(),
        "数量必须大于 0"
    );

    let review = form(&definition, "procurement_review_task");
    let no_supplier = json!({
        "decision": "approve", "supplier": "", "quote_amount": 3100, "expected_date": "2027-01-10"
    });
    assert!(
        validate_submission(Some(&review), &no_supplier).is_err(),
        "未填供应商不得立项"
    );

    let ok = json!({
        "decision": "approve", "supplier": "南宁机电设备有限公司",
        "quote_amount": 3100, "expected_date": "2027-01-10"
    });
    assert!(validate_submission(Some(&review), &ok).is_ok());
}

#[test]
fn leave_approval_requires_decision_and_opinion() {
    let definition = definition(LEAVE);
    let approval = form(&definition, "manager_approval_task");

    assert!(
        validate_submission(Some(&approval), &json!({ "decision": "approve" })).is_err(),
        "只勾结论不写意见必须被拒"
    );
    assert!(
        validate_submission(
            Some(&approval),
            &json!({ "decision": "maybe", "opinion": "看着办" })
        )
        .is_err(),
        "结论只能是同意或驳回"
    );
    let ok = json!({ "decision": "approve", "opinion": "同意，注意交接", "approved_days": 2 });
    assert!(validate_submission(Some(&approval), &ok).is_ok());
}
