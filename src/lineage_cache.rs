use std::collections::VecDeque;
use std::sync::{Arc, Mutex, OnceLock};

use crate::lineage::{LineageErr, Prepared};

const RECENT_ROOTS: usize = 8;
const RECENT_BYTES: usize = 8 * 1024 * 1024;

/// One prepared revision shared by every lineage request. Keep recent family
/// responses so clients selecting the same root can share their JSON too.
pub struct LineageCache {
    prepared: Prepared,
    bodies: Mutex<VecDeque<(String, Arc<String>)>>,
    summary: OnceLock<Arc<String>>,
    prs: OnceLock<Arc<String>>,
    board: OnceLock<Arc<String>>,
}

impl LineageCache {
    pub fn new(prepared: Prepared) -> Self {
        Self { prepared, bodies: Mutex::new(VecDeque::new()), summary: OnceLock::new(), prs: OnceLock::new(), board: OnceLock::new() }
    }

    pub fn summary(&self) -> Result<Arc<String>, LineageErr> {
        cached_body(&self.summary, || self.prepared.render_summary())
    }

    pub fn prs(&self) -> Result<Arc<String>, LineageErr> {
        cached_body(&self.prs, || self.prepared.render_prs())
    }

    pub fn board(&self) -> Result<Arc<String>, LineageErr> {
        cached_body(&self.board, || self.prepared.render_board())
    }

    pub fn render(&self, root: Option<&str>) -> Result<Arc<String>, LineageErr> {
        let id = self.prepared.root_id(root)?;
        let mut bodies = self.bodies.lock().unwrap();
        if let Some(index) = bodies.iter().position(|(key, _)| key == id) {
            let entry = bodies.remove(index).unwrap();
            let body = entry.1.clone();
            bodies.push_back(entry);
            return Ok(body);
        }
        let body = Arc::new(self.prepared.render(root)?);
        bodies.push_back((id.to_string(), body.clone()));
        while bodies.len() > RECENT_ROOTS
            || (bodies.len() > 1 && bodies.iter().map(|(_, body)| body.len()).sum::<usize>() > RECENT_BYTES)
        {
            bodies.pop_front();
        }
        Ok(body)
    }
}

fn cached_body(
    cell: &OnceLock<Arc<String>>,
    render: impl FnOnce() -> Result<String, LineageErr>,
) -> Result<Arc<String>, LineageErr> {
    if let Some(body) = cell.get() {
        return Ok(body.clone());
    }
    let body = Arc::new(render()?);
    Ok(cell.get_or_init(|| body).clone())
}
