mock_provider "openstack" {
  override_during = plan
  mock_data "openstack_identity_auth_scope_v3" {
    defaults = { project_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
  }
  mock_data "openstack_networking_subnet_v2" {
    defaults = {
      id          = "11111111-1111-4111-8111-111111111111"
      network_id  = "control-network"
      cidr        = "10.10.0.0/24"
      gateway_ip  = "10.10.0.1"
      enable_dhcp = true
    }
  }
  mock_data "openstack_networking_network_v2" {
    defaults = { id = "control-network", shared = "false", status = "ACTIVE" }
  }
  mock_resource "openstack_compute_instance_v2" {
    defaults = { id = "stable-control" }
  }
  mock_resource "openstack_blockstorage_volume_v3" {
    defaults = { id = "state-disk" }
  }
  mock_resource "openstack_networking_secgroup_v2" {
    defaults = { id = "control-sg" }
  }
  mock_resource "openstack_networking_port_v2" {
    defaults = { id = "control-port", all_fixed_ips = ["10.10.0.10"], all_security_group_ids = ["control-sg"] }
  }
}

variables {
  role  = "control"
  cloud = "mock-control"
}

run "stable_private_controller" {
  command = plan
  assert {
    condition = (
      length(openstack_compute_instance_v2.control) == 1 &&
      one(openstack_compute_instance_v2.control[0].network).port == "control-port" &&
      openstack_compute_instance_v2.control[0].metadata.open_bot_role == "control" &&
      output.nova_pool == null
    )
    error_message = "Use exactly one private control VM and no pool credentials."
  }
  assert {
    condition = (
      openstack_compute_volume_attach_v2.state[0].volume_id == openstack_blockstorage_volume_v3.state[0].id &&
      openstack_compute_volume_attach_v2.state[0].instance_id == openstack_compute_instance_v2.control[0].id &&
      !openstack_compute_volume_attach_v2.state[0].multiattach &&
      openstack_blockstorage_volume_v3.state[0].size == 100
    )
    error_message = "Keep state on a single, separately managed volume."
  }
  assert {
    condition = (
      !openstack_objectstorage_container_v1.backups[0].force_destroy &&
      openstack_objectstorage_container_v1.backups[0].container_read == "" &&
      openstack_objectstorage_container_v1.backups[0].container_write == ""
    )
    error_message = "Private backup ACLs are mandatory."
  }
  assert {
    condition = (
      terraform_data.binding.triggers_replace.image == var.fleet.control.image &&
      terraform_data.binding.triggers_replace.flavor == var.fleet.control.flavor_id
    )
    error_message = "Keep the control image and size in the protected state binding."
  }
  assert {
    condition     = openstack_networking_port_v2.private.port_security_enabled && openstack_networking_secgroup_v2.private.delete_default_rules
    error_message = "Require port security and remove default rules."
  }
  assert {
    condition = { for name, rule in openstack_networking_secgroup_rule_v2.private :
      name => [rule.direction, rule.ethertype, rule.protocol, rule.port_range_min, rule.port_range_max, rule.remote_ip_prefix, rule.security_group_id]
      } == {
      ssh                = ["ingress", "IPv4", "tcp", 22, 22, "10.10.0.5/32", "control-sg"]
      supervise          = ["egress", "IPv4", "tcp", 22, 22, "10.10.0.20/32", "control-sg"]
      "manual-10.10.0.7" = ["egress", "IPv4", "tcp", 22, 22, "10.10.0.7/32", "control-sg"]
      "manual-10.10.0.8" = ["egress", "IPv4", "tcp", 22, 22, "10.10.0.8/32", "control-sg"]
      relay              = ["egress", "IPv4", "tcp", 443, 443, "10.10.0.6/32", "control-sg"]
    }
    error_message = "Only the exact approved firewall rules may be present."
  }
}

run "wrong_project" {
  command = plan
  override_data {
    target = data.openstack_identity_auth_scope_v3.current
    values = { project_id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
  }
  expect_failures = [data.openstack_identity_auth_scope_v3.current]
}

run "wrong_address" {
  command = plan
  override_data {
    target = data.openstack_networking_subnet_v2.private
    values = {
      id          = "11111111-1111-4111-8111-111111111111"
      network_id  = "control-network"
      cidr        = "10.11.0.0/24"
      gateway_ip  = "10.11.0.1"
      enable_dhcp = true
    }
  }
  expect_failures = [data.openstack_networking_subnet_v2.private]
}

run "shared_network" {
  command = plan
  override_data {
    target = data.openstack_networking_network_v2.private
    values = { id = "control-network", shared = "true", status = "ACTIVE" }
  }
  expect_failures = [data.openstack_networking_network_v2.private]
}
