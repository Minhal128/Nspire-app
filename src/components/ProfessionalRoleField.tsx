import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { rolesForPortal } from '../services/web/reportRules';

type Props = { portal: string; value: string; onChange: (role: string) => void; signIn?: boolean };

export default function ProfessionalRoleField({ portal, value, onChange, signIn }: Props) {
  const choices = rolesForPortal(portal);
  if (!choices.length) return null;
  return <View style={styles.field} accessibilityRole="radiogroup" accessibilityLabel="Professional role">
    <Text style={styles.label}>Professional role</Text>
    {choices.map(role => <Pressable key={role} accessibilityRole="radio" accessibilityState={{ checked: value === role }}
      style={[styles.choice, value === role && styles.selected]} onPress={() => onChange(role)}>
      <Text style={styles.label}>{value === role ? '●' : '○'}  {signIn && portal.toLowerCase() === 'inspector' ? 'Sign In as ' : ''}{role}</Text>
    </Pressable>)}
  </View>;
}

const styles = StyleSheet.create({
  field: { gap: 6, marginBottom: 14 },
  label: { fontWeight: '600', color: '#075875', fontSize: 15 },
  choice: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: '#bdd3dc' },
  selected: { backgroundColor: '#e8f4f8', borderColor: '#006795' },
});
