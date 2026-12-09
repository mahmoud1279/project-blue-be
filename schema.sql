CREATE DATABASE IF NOT EXISTS helpdesk CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE helpdesk;

CREATE TABLE IF NOT EXISTS departments (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL UNIQUE,
  description VARCHAR(255),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS priorities (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(40) NOT NULL UNIQUE,
  level TINYINT UNSIGNED NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS ticket_types (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(80) NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS statuses (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(40) NOT NULL UNIQUE,
  color VARCHAR(20) NOT NULL DEFAULT '#64748b'
);

CREATE TABLE IF NOT EXISTS employees (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  full_name VARCHAR(150) NOT NULL,
  email VARCHAR(190) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('super_admin','department_head','employee') NOT NULL DEFAULT 'employee',
  department_id INT UNSIGNED NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_employee_department FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS password_change_requests (
  employee_id INT UNSIGNED PRIMARY KEY,
  status VARCHAR(8) NOT NULL CHECK (status IN ('pending', 'approved', 'used')),
  requested_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tickets (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ticket_number VARCHAR(30) NOT NULL UNIQUE,
  title VARCHAR(180) NOT NULL,
  description TEXT NOT NULL,
  created_by INT UNSIGNED NOT NULL,
  department_id INT UNSIGNED NOT NULL,
  priority_id INT UNSIGNED NOT NULL,
  type_id INT UNSIGNED NOT NULL,
  status_id INT UNSIGNED NOT NULL,
  assigned_to INT UNSIGNED NULL,
  accepted_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_ticket_creator FOREIGN KEY (created_by) REFERENCES employees(id),
  CONSTRAINT fk_ticket_department FOREIGN KEY (department_id) REFERENCES departments(id),
  CONSTRAINT fk_ticket_priority FOREIGN KEY (priority_id) REFERENCES priorities(id),
  CONSTRAINT fk_ticket_type FOREIGN KEY (type_id) REFERENCES ticket_types(id),
  CONSTRAINT fk_ticket_status FOREIGN KEY (status_id) REFERENCES statuses(id),
  CONSTRAINT fk_ticket_assignee FOREIGN KEY (assigned_to) REFERENCES employees(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS ticket_events (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ticket_id INT UNSIGNED NOT NULL,
  kind VARCHAR(20) NOT NULL,
  actor_id INT UNSIGNED NULL,
  assignee_id INT UNSIGNED NULL,
  status_name VARCHAR(40) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  read_at TIMESTAMP NULL DEFAULT NULL,
  INDEX ticket_event_history (ticket_id, id),
  INDEX ticket_event_inbox (assignee_id, id),
  FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE,
  FOREIGN KEY (actor_id) REFERENCES employees(id) ON DELETE SET NULL,
  FOREIGN KEY (assignee_id) REFERENCES employees(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS ticket_comments (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ticket_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE,
  FOREIGN KEY (employee_id) REFERENCES employees(id)
);

INSERT IGNORE INTO departments (name, description) VALUES
 ('IT Support','Hardware, software, and access requests'),
 ('Human Resources','People operations and employee requests'),
 ('Finance','Payments, invoices, and finance systems');
INSERT IGNORE INTO priorities (name, level) VALUES ('Low',1),('Medium',2),('High',3),('Urgent',4);
INSERT IGNORE INTO ticket_types (name) VALUES ('Incident'),('Service Request'),('Question'),('Access Request');
INSERT IGNORE INTO statuses (name, color) VALUES ('Pending','#f59e0b'),('Assigned','#2563eb'),('Accepted','#2563eb'),('In Progress','#8b5cf6'),('Resolved','#16a34a'),('Rejected','#dc2626');

-- The first super admin is created safely by the API on first start.
